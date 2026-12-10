import "react-native-gesture-handler";
import { registerRootComponent } from "expo";
import * as SplashScreen from "expo-splash-screen";

import { App } from "./src/App.tsx";

void SplashScreen.preventAutoHideAsync();

registerRootComponent(App);
