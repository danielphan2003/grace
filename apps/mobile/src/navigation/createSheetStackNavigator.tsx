import { ModalScreen } from "app-graceuikit";
import {
  type ReactNode,
  useCallback,
  useLayoutEffect,
  useMemo,
  useState,
  useSyncExternalStore,
} from "react";
import {
  createNavigatorFactory,
  type DefaultNavigatorOptions,
  NativeStackHost,
  NavigationStack,
  type ParamListBase,
  StackActions,
  type StackActionHelpers,
  type StackNavigationOptions,
  type StackNavigationProp,
  type StackNavigationState,
  StackRouter,
  type StackRouterOptions,
  StackScreen,
  type TypedNavigator,
  useNavigationBuilder,
} from "nitro-ui-navigation";
import {
  registerView,
  type SharedViewProps,
  useRootContext,
  type ViewController,
  ViewControllerContext,
  viewPropsSetters,
} from "nitro-ui-renderer";

export type Presentation = "card" | "formSheet" | "pageSheet" | "fullScreenModal";

export interface SheetStackNavigationOptions extends Omit<StackNavigationOptions, "presentation"> {
  readonly presentation?: Presentation;
  readonly sheetDetents?: readonly number[];
}

type NavigatorProps = DefaultNavigatorOptions<
  ParamListBase,
  undefined,
  StackNavigationState<ParamListBase>,
  SheetStackNavigationOptions,
  Record<string, never>,
  StackNavigationProp<ParamListBase>
> &
  StackRouterOptions;

type Builder = ReturnType<
  typeof useNavigationBuilder<
    StackNavigationState<ParamListBase>,
    StackRouterOptions,
    StackActionHelpers<ParamListBase>,
    SheetStackNavigationOptions,
    Record<string, never>
  >
>;
type Route = Builder["state"]["routes"][number];

interface ModalHostProps extends SharedViewProps {
  readonly modal: ModalScreen;
  readonly presentation: string;
  readonly detents: number[];
  readonly onDismiss: () => void;
}

declare module "nitro-ui-renderer" {
  interface ViewDefinitionMap {
    ModalScreen: { view: ModalScreen; props: ModalHostProps };
  }
}

const ModalHost = registerView("ModalScreen", (props) => props.modal, {
  ...viewPropsSetters,
  presentation: (view, presentation) => {
    view.presentation = presentation;
  },
  detents: (view, detents) => {
    view.detents = detents;
  },
  onDismiss: (view, listener) => {
    view.setOnDismiss(listener);
  },
});

function isPresentedOptions(options: SheetStackNavigationOptions): boolean {
  return options.presentation !== undefined && options.presentation !== "card";
}

function SheetStackNavigator(props: NavigatorProps) {
  const { state, navigation, descriptors, render } = useNavigationBuilder<
    StackNavigationState<ParamListBase>,
    StackRouterOptions,
    StackActionHelpers<ParamListBase>,
    SheetStackNavigationOptions,
    Record<string, never>
  >(StackRouter, props);

  const descriptorFor = (route: Route) => {
    const descriptor = descriptors[route.key];
    if (descriptor === undefined) throw new Error(`Missing descriptor for ${route.name}`);
    return descriptor;
  };

  const groups: Route[][] = [];
  for (const route of state.routes) {
    const options = descriptorFor(route).options;
    if (groups.length === 0 || isPresentedOptions(options)) groups.push([]);
    groups[groups.length - 1]!.push(route);
  }

  const dismissGroup = (rootKey: string) => {
    const current = navigation.getState();
    const index = current.routes.findIndex((route) => route.key === rootKey);
    if (index <= 0) return;
    navigation.dispatch({
      ...StackActions.pop(current.routes.length - index),
      target: current.key,
    });
  };

  const stackOf = (routes: Route[], ownedByModal = false) => (
    <GroupStack navigation={navigation} stateKey={state.key} ownedByModal={ownedByModal}>
      {routes.map((route) => {
        const descriptor = descriptorFor(route);
        return (
          <StackScreen
            key={route.key}
            title={descriptor.options.title ?? route.name}
            headerShown={descriptor.options.headerShown ?? true}
            headerTintColor={descriptor.options.headerTintColor}
            presentation="card"
            onAndroidBackPress={descriptor.options.onAndroidBackPress}
            sharedElementId={descriptor.options.sharedElementId}
            sheetAllowedDetents={undefined}
            sheetInitialDetentIndex={undefined}
            sheetGrabberVisible={undefined}
            sheetCornerRadius={undefined}
            tabBarImage={undefined}
            tabBarSFSymbol={undefined}
            tabBarBadge={undefined}
          >
            {descriptor.render()}
          </StackScreen>
        );
      })}
    </GroupStack>
  );

  const [base, ...presented] = groups;
  return render(
    <>
      {base === undefined ? null : stackOf(base)}
      {presented.map((routes) => {
        const root = routes[0]!;
        const options = descriptorFor(root).options;
        return (
          <PresentedGroup
            key={root.key}
            presentation={options.presentation ?? "formSheet"}
            detents={options.sheetDetents ?? []}
            onDismiss={() => dismissGroup(root.key)}
          >
            {stackOf(routes, true)}
          </PresentedGroup>
        );
      })}
    </>,
  );
}

function GroupStack(props: {
  readonly navigation: Builder["navigation"];
  readonly stateKey: string;
  readonly ownedByModal?: boolean;
  readonly children: ReactNode;
}) {
  const parent = useRootContext();
  const [stack] = useState(() => new NavigationStack());
  const { navigation, stateKey, ownedByModal = false } = props;
  // oxlint-disable-next-line grace/no-unreasoned-state-sync -- attaches native NavigationStack to parent ViewController and listens for native pops
  useLayoutEffect(() => {
    stack.attachTo(parent);
    const subscription = stack.addOnPopListener((count) => {
      navigation.dispatch({ ...StackActions.pop(count), target: stateKey });
    });
    return () => {
      subscription.remove();
      // Keep the sheet's native view tree attached while BottomSheetDialog runs its
      // dismiss animation so programmatic goBack() never flashes a blank sheet.
      if (!ownedByModal) {
        stack.removeFromParent();
      }
    };
  }, [stack, parent, navigation, stateKey, ownedByModal]);
  return (
    <NativeStackHost stack={stack} layout={{ flex: 1 }}>
      {props.children}
    </NativeStackHost>
  );
}

function PresentedGroup(props: {
  readonly presentation: Presentation;
  readonly detents: readonly number[];
  readonly onDismiss: () => void;
  readonly children: ReactNode;
}) {
  const [modal] = useState(() => new ModalScreen());
  const size = useViewControllerSize(modal.viewController);
  const dismissOnUnmount = useCallback(() => () => modal.dismiss(), [modal]);
  return (
    <ModalHost
      modal={modal}
      ref={dismissOnUnmount}
      presentation={props.presentation}
      detents={[...props.detents]}
      onDismiss={props.onDismiss}
      layout={{ position: "absolute", top: 0, left: 0, width: size.width, height: size.height }}
    >
      <ViewControllerContext.Provider value={modal.viewController}>
        {props.children}
      </ViewControllerContext.Provider>
    </ModalHost>
  );
}

function createSizeStore(controller: ViewController) {
  let snapshot = { width: 0, height: 0 };
  return {
    getSnapshot: () => {
      const frame = controller.view.getFrame();
      if (frame.width !== snapshot.width || frame.height !== snapshot.height) {
        snapshot = { width: frame.width, height: frame.height };
      }
      return snapshot;
    },
    subscribe: (onChange: () => void) => controller.addOnSizeChangedListener(onChange).remove,
  };
}

function useViewControllerSize(controller: ViewController) {
  const store = useMemo(() => createSizeStore(controller), [controller]);
  return useSyncExternalStore(store.subscribe, store.getSnapshot);
}

type SheetStackTypeBag<ParamList extends ParamListBase> = {
  ParamList: ParamList;
  NavigatorID: undefined;
  State: StackNavigationState<ParamList>;
  ScreenOptions: SheetStackNavigationOptions;
  EventMap: Record<string, never>;
  NavigationList: {
    [RouteName in keyof ParamList]: StackNavigationProp<ParamList, RouteName>;
  };
  Navigator: typeof SheetStackNavigator;
};

export const createSheetStackNavigator: <ParamList extends ParamListBase>() => TypedNavigator<
  SheetStackTypeBag<ParamList>
> = createNavigatorFactory(SheetStackNavigator);
