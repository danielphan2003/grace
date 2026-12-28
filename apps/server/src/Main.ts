import * as Layer from "effect/Layer";

import * as CoverUpgrader from "./acquisition/CoverUpgrader.ts";
import * as LosslessUpgrader from "./acquisition/LosslessUpgrader.ts";
import * as LyricsEnricher from "./acquisition/LyricsEnricher.ts";
import * as AuthService from "./auth/AuthService.ts";
import * as MetadataRefresh from "./http/MetadataRefresh.ts";
import * as Routes from "./http/Routes.ts";
import * as SubsonicRoutes from "./http/SubsonicRoutes.ts";
import * as AudioMuseClient from "./library/AudioMuseClient.ts";
import * as CoverOptimizer from "./library/CoverOptimizer.ts";
import * as LibraryStore from "./library/LibraryStore.ts";
import * as MediaFiles from "./library/MediaFiles.ts";
import * as RelayServer from "./relay/RelayServer.ts";
import * as LibraryScanner from "./scanner/LibraryScanner.ts";
import * as SyncHub from "./sync/SyncHub.ts";

const coreServices = Layer.mergeAll(
  AuthService.layer,
  AudioMuseClient.layer,
  CoverOptimizer.layer,
  MediaFiles.layer,
  SyncHub.layer,
  RelayServer.layer,
).pipe(Layer.provideMerge(LibraryStore.layer));

const enrichmentServices = Layer.mergeAll(LibraryScanner.layer, LyricsEnricher.layer).pipe(
  Layer.provideMerge(coreServices),
);

export const services = Layer.mergeAll(
  LosslessUpgrader.layer,
  CoverUpgrader.layer,
  MetadataRefresh.layer,
).pipe(Layer.provideMerge(enrichmentServices));

export const router = Layer.mergeAll(
  Routes.layer,
  SubsonicRoutes.layer,
  RelayServer.routesLayer,
).pipe(Layer.provideMerge(services));
