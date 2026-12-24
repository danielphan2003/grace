import { GraceGlassPillView, GraceGlassScopeView } from "app-graceuikit";
import { registerView, type SharedViewProps, viewPropsSetters } from "nitro-ui-renderer";

declare module "nitro-ui-renderer" {
  interface ViewDefinitionMap {
    GraceGlassScopeView: {
      view: GraceGlassScopeView;
      props: SharedViewProps & { readonly includeParent: boolean };
    };
    GraceGlassPillView: {
      view: GraceGlassPillView;
      props: SharedViewProps & { readonly seekFeedback: boolean };
    };
  }
}

/** The first child supplies the backdrop for later siblings. Stack transparent layers with includeParent. */
export const GraceGlassScope = registerView(
  "GraceGlassScopeView",
  () => new GraceGlassScopeView(),
  {
    ...viewPropsSetters,
    includeParent: (view, value) => {
      view.includeParent = value;
    },
  },
);

export const GraceGlassPill = registerView("GraceGlassPillView", () => new GraceGlassPillView(), {
  ...viewPropsSetters,
  seekFeedback: (view, value) => {
    view.seekFeedback = value;
  },
});
