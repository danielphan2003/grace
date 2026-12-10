import * as Layer from "effect/Layer";

import * as Database from "./db/Database.ts";
import * as Routes from "./http/Routes.ts";
import * as LibraryStore from "./library/LibraryStore.ts";

export const services = Layer.mergeAll(Database.layer, LibraryStore.layer);

export const router = Routes.layer.pipe(Layer.provideMerge(services));
