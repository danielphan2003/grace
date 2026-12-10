import * as Layer from "effect/Layer";

import * as Routes from "./http/Routes.ts";
import * as LibraryStore from "./library/LibraryStore.ts";

export const services = LibraryStore.layer;

export const router = Routes.layer.pipe(Layer.provideMerge(services));
