import * as Layer from "effect/Layer";

import * as AuthService from "./auth/AuthService.ts";
import * as Routes from "./http/Routes.ts";
import * as SubsonicRoutes from "./http/SubsonicRoutes.ts";
import * as AudioMuseClient from "./library/AudioMuseClient.ts";
import * as LibraryStore from "./library/LibraryStore.ts";
import * as MediaFiles from "./library/MediaFiles.ts";
import * as LibraryScanner from "./scanner/LibraryScanner.ts";
import * as SyncHub from "./sync/SyncHub.ts";

const coreServices = Layer.mergeAll(
  AuthService.layer,
  AudioMuseClient.layer,
  MediaFiles.layer,
  SyncHub.layer,
).pipe(Layer.provideMerge(LibraryStore.layer));

export const services = LibraryScanner.layer.pipe(Layer.provideMerge(coreServices));

export const router = Layer.mergeAll(Routes.layer, SubsonicRoutes.layer).pipe(
  Layer.provideMerge(services),
);
