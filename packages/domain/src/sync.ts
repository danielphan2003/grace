import type { SyncCursor, TrackId } from "@grace/contracts";

export interface MutationEnvelope<T> {
  readonly operationId: string;
  readonly baseCursor: SyncCursor;
  readonly payload: T;
}

export interface SyncCheckpoint {
  readonly cursor: SyncCursor;
  readonly pendingOperations: readonly string[];
}

export type DomainEvent =
  | { readonly _tag: "TrackUpserted"; readonly cursor: SyncCursor; readonly trackId: TrackId }
  | { readonly _tag: "TrackRemoved"; readonly cursor: SyncCursor; readonly trackId: TrackId }
  | {
      readonly _tag: "FavoriteChanged";
      readonly cursor: SyncCursor;
      readonly trackId: TrackId;
      readonly favorite: boolean;
    };

export const appendPendingOperation = (
  checkpoint: SyncCheckpoint,
  operationId: string,
): SyncCheckpoint =>
  checkpoint.pendingOperations.includes(operationId)
    ? checkpoint
    : { ...checkpoint, pendingOperations: [...checkpoint.pendingOperations, operationId] };

export const acknowledgeOperation = (
  checkpoint: SyncCheckpoint,
  operationId: string,
): SyncCheckpoint => ({
  ...checkpoint,
  pendingOperations: checkpoint.pendingOperations.filter((id) => id !== operationId),
});

export const applyEvents = (
  checkpoint: SyncCheckpoint,
  events: readonly DomainEvent[],
): SyncCheckpoint => {
  let cursor = checkpoint.cursor;
  for (const event of events) {
    if (event.cursor > cursor) cursor = event.cursor;
  }
  return cursor === checkpoint.cursor ? checkpoint : { ...checkpoint, cursor };
};
