// @effect-diagnostics globalDate:off -- Immutable favorite set views over copy-on-write order overlays.
import type { TrackId } from "@grace/contracts";
import { scopedTrackIdForEnvironment } from "./environmentRegistry.ts";
import type { EnvironmentId } from "./environments.ts";
import { isOnDemandTrackId } from "./parsers.ts";

const ORDERED_SET_FLATTEN_DEPTH = 24;
const MAP_FLATTEN_DEPTH = 24;

interface OrderedSetOp<T> {
  readonly value: T;
  readonly present: boolean;
}

const flattenLimitForSize = (size: number): number => Math.max(64, Math.min(2_048, size >> 3));

const iterateSetLike = <U>(other: ReadonlySetLike<U>, visit: (value: U) => void): void => {
  const iterator = other.keys();
  while (true) {
    const next = iterator.next();
    if (next.done === true) break;
    visit(next.value);
  }
};

class ImmutableOrderedSet<T> implements ReadonlySet<T> {
  readonly base: ReadonlySet<T>;
  readonly ops: ReadonlyArray<OrderedSetOp<T>>;
  readonly membership: ReadonlyMap<T, boolean>;
  readonly size: number;
  readonly depth: number;
  private ordered: Set<T> | null = null;

  constructor(
    base: ReadonlySet<T>,
    ops: ReadonlyArray<OrderedSetOp<T>>,
    membership: ReadonlyMap<T, boolean>,
    size: number,
    depth: number,
  ) {
    this.base = base;
    this.ops = ops;
    this.membership = membership;
    this.size = size;
    this.depth = depth;
  }

  has(value: T): boolean {
    const own = this.membership.get(value);
    if (own !== undefined) return own;
    return this.base.has(value);
  }

  materialize(): Set<T> {
    if (this.ordered !== null) return this.ordered;
    const baseOrdered =
      this.base instanceof ImmutableOrderedSet ? this.base.materialize() : this.base;
    const result = new Set<T>(baseOrdered);
    for (const op of this.ops) {
      if (op.present) result.add(op.value);
      else result.delete(op.value);
    }
    this.ordered = result;
    return result;
  }

  forEach(callbackfn: (value: T, value2: T, set: ReadonlySet<T>) => void, thisArg?: unknown): void {
    for (const value of this.materialize()) {
      callbackfn.call(thisArg, value, value, this);
    }
  }

  entries(): SetIterator<[T, T]> {
    return this.materialize().entries();
  }

  keys(): SetIterator<T> {
    return this.materialize().keys();
  }

  values(): SetIterator<T> {
    return this.materialize().values();
  }

  [Symbol.iterator](): SetIterator<T> {
    return this.materialize().values();
  }

  union<U>(other: ReadonlySetLike<U>): Set<T | U> {
    const result = new Set<T | U>(this.materialize());
    iterateSetLike(other, (value) => result.add(value));
    return result;
  }

  intersection<U>(other: ReadonlySetLike<U>): Set<T & U> {
    const result = new Set<T & U>();
    for (const value of this.materialize()) {
      if (other.has(value as unknown as U)) result.add(value as T & U);
    }
    return result;
  }

  difference<U>(other: ReadonlySetLike<U>): Set<T> {
    const result = new Set<T>();
    for (const value of this.materialize()) {
      if (!other.has(value as unknown as U)) result.add(value);
    }
    return result;
  }

  symmetricDifference<U>(other: ReadonlySetLike<U>): Set<T | U> {
    const result = new Set<T | U>(this.materialize());
    iterateSetLike(other, (value) => {
      if (this.has(value as unknown as T)) result.delete(value);
      else result.add(value);
    });
    return result;
  }

  isSubsetOf(other: ReadonlySetLike<unknown>): boolean {
    for (const value of this.materialize()) {
      if (!other.has(value)) return false;
    }
    return true;
  }

  isSupersetOf(other: ReadonlySetLike<unknown>): boolean {
    let result = true;
    iterateSetLike(other, (value) => {
      if (!this.has(value as T)) result = false;
    });
    return result;
  }

  isDisjointFrom(other: ReadonlySetLike<unknown>): boolean {
    for (const value of this.materialize()) {
      if (other.has(value)) return false;
    }
    return true;
  }
}

const collapsedRootLayer = <T>(
  base: ImmutableOrderedSet<T>,
): {
  readonly root: ReadonlySet<T>;
  readonly ops: Array<OrderedSetOp<T>>;
  readonly membership: Map<T, boolean>;
} => {
  const layers: Array<ImmutableOrderedSet<T>> = [];
  let node: ReadonlySet<T> = base;
  while (node instanceof ImmutableOrderedSet) {
    layers.push(node);
    node = node.base;
  }
  const ops: Array<OrderedSetOp<T>> = [];
  const membership = new Map<T, boolean>();
  for (let index = layers.length - 1; index >= 0; index -= 1) {
    const layer = layers[index]!;
    for (const op of layer.ops) ops.push(op);
    for (const [key, present] of layer.membership) membership.set(key, present);
  }
  return { root: node, ops, membership };
};

const appendOrderedOp = <T>(base: ReadonlySet<T>, value: T, present: boolean): ReadonlySet<T> => {
  const size = base.size + (present ? 1 : -1);
  let root: ReadonlySet<T> = base;
  let ops: Array<OrderedSetOp<T>> = [{ value, present }];
  let membership = new Map<T, boolean>([[value, present]]);
  let depth = 1;
  if (base instanceof ImmutableOrderedSet) {
    if (base.depth >= ORDERED_SET_FLATTEN_DEPTH) {
      const collapsed = collapsedRootLayer(base);
      root = collapsed.root;
      ops = [...collapsed.ops, { value, present }];
      membership = collapsed.membership;
      membership.set(value, present);
    } else {
      depth = base.depth + 1;
    }
  }
  if (ops.length >= flattenLimitForSize(size)) {
    const flattened = new Set<T>(root);
    for (const op of ops) {
      if (op.present) flattened.add(op.value);
      else flattened.delete(op.value);
    }
    return flattened;
  }
  return new ImmutableOrderedSet(root, ops, membership, size, depth);
};

export const orderedSetAdd = <T>(set: ReadonlySet<T>, value: T): ReadonlySet<T> => {
  if (set.has(value)) return set;
  return appendOrderedOp(set, value, true);
};

export const orderedSetDelete = <T>(set: ReadonlySet<T>, value: T): ReadonlySet<T> => {
  if (!set.has(value)) return set;
  return appendOrderedOp(set, value, false);
};

export const emptyOrderedSet = <T>(): ReadonlySet<T> => new Set<T>();

export const rawFavoriteIdForSessionScoped = (
  scopedId: TrackId,
  sessionId: EnvironmentId,
  primaryRemoteEnvId: EnvironmentId | null,
): TrackId | null => {
  if (sessionId === primaryRemoteEnvId || isOnDemandTrackId(scopedId)) return scopedId;
  const prefix = `${encodeURIComponent(sessionId)}:`;
  if (!scopedId.startsWith(prefix)) return null;
  return scopedId.slice(prefix.length) as TrackId;
};

export class SingleSessionFavoriteSet implements ReadonlySet<TrackId> {
  readonly size: number;
  private readonly localOrder: ReadonlySet<TrackId>;
  private readonly sessionOrder: ReadonlySet<TrackId>;
  private readonly pendingAdded: ReadonlyArray<TrackId>;
  private readonly pendingRemoved: ReadonlySet<TrackId>;
  private readonly pendingAddedSet: ReadonlySet<TrackId>;
  private readonly virtualIds: ReadonlyArray<TrackId>;
  private readonly virtualSet: ReadonlySet<TrackId>;
  private ordered: Set<TrackId> | null = null;

  constructor(args: {
    readonly localOrder: ReadonlySet<TrackId>;
    readonly sessionOrder: ReadonlySet<TrackId>;
    readonly pendingAdded: ReadonlyArray<TrackId>;
    readonly pendingRemoved: ReadonlySet<TrackId>;
    readonly virtualIds: ReadonlyArray<TrackId>;
    readonly size?: number;
  }) {
    this.localOrder = args.localOrder;
    this.sessionOrder = args.sessionOrder;
    this.pendingAdded = args.pendingAdded;
    this.pendingRemoved = args.pendingRemoved;
    this.pendingAddedSet = new Set(args.pendingAdded);
    this.virtualIds = args.virtualIds;
    this.virtualSet = new Set(args.virtualIds);
    if (args.size !== undefined) {
      this.size = args.size;
      return;
    }
    let overlaySize = args.sessionOrder.size;
    for (const id of args.pendingRemoved) {
      if (args.sessionOrder.has(id)) overlaySize -= 1;
    }
    for (const id of args.pendingAdded) {
      if (!args.sessionOrder.has(id)) overlaySize += 1;
    }
    let size = overlaySize;
    for (const id of args.localOrder) {
      if (!this.overlayHas(id)) size += 1;
    }
    for (const id of args.virtualIds) {
      if (!this.overlayHas(id) && !args.localOrder.has(id)) size += 1;
    }
    this.size = size;
  }

  private overlayHas(id: TrackId): boolean {
    return (
      this.pendingAddedSet.has(id) || (this.sessionOrder.has(id) && !this.pendingRemoved.has(id))
    );
  }

  has(id: TrackId): boolean {
    return this.localOrder.has(id) || this.overlayHas(id) || this.virtualSet.has(id);
  }

  materialize(): Set<TrackId> {
    if (this.ordered !== null) return this.ordered;
    const result = new Set<TrackId>();
    for (const id of this.localOrder) result.add(id);
    for (const id of this.pendingAdded) result.add(id);
    for (const id of this.sessionOrder) {
      if (!this.pendingRemoved.has(id)) result.add(id);
    }
    for (const id of this.virtualIds) result.add(id);
    this.ordered = result;
    return result;
  }

  forEach(
    callbackfn: (value: TrackId, value2: TrackId, set: ReadonlySet<TrackId>) => void,
    thisArg?: unknown,
  ): void {
    for (const value of this.materialize()) {
      callbackfn.call(thisArg, value, value, this);
    }
  }

  entries(): SetIterator<[TrackId, TrackId]> {
    return this.materialize().entries();
  }

  keys(): SetIterator<TrackId> {
    return this.materialize().keys();
  }

  values(): SetIterator<TrackId> {
    return this.materialize().values();
  }

  [Symbol.iterator](): SetIterator<TrackId> {
    return this.materialize().values();
  }

  union<U>(other: ReadonlySetLike<U>): Set<TrackId | U> {
    const result = new Set<TrackId | U>(this.materialize());
    iterateSetLike(other, (value) => result.add(value));
    return result;
  }

  intersection<U>(other: ReadonlySetLike<U>): Set<TrackId & U> {
    const result = new Set<TrackId & U>();
    for (const value of this.materialize()) {
      if (other.has(value as unknown as U)) result.add(value as TrackId & U);
    }
    return result;
  }

  difference<U>(other: ReadonlySetLike<U>): Set<TrackId> {
    const result = new Set<TrackId>();
    for (const value of this.materialize()) {
      if (!other.has(value as unknown as U)) result.add(value);
    }
    return result;
  }

  symmetricDifference<U>(other: ReadonlySetLike<U>): Set<TrackId | U> {
    const result = new Set<TrackId | U>(this.materialize());
    iterateSetLike(other, (value) => {
      if (this.has(value as unknown as TrackId)) result.delete(value);
      else result.add(value);
    });
    return result;
  }

  isSubsetOf(other: ReadonlySetLike<unknown>): boolean {
    for (const value of this.materialize()) {
      if (!other.has(value)) return false;
    }
    return true;
  }

  isSupersetOf(other: ReadonlySetLike<unknown>): boolean {
    let result = true;
    iterateSetLike(other, (value) => {
      if (!this.has(value as TrackId)) result = false;
    });
    return result;
  }

  isDisjointFrom(other: ReadonlySetLike<unknown>): boolean {
    for (const value of this.materialize()) {
      if (other.has(value)) return false;
    }
    return true;
  }
}

export interface StoreFavoriteSetSection {
  readonly id: EnvironmentId;
  readonly order: ReadonlySet<TrackId>;
}

export class StoreFavoriteSet implements ReadonlySet<TrackId> {
  readonly size: number;
  private readonly primaryRemoteEnvId: EnvironmentId | null;
  private readonly localOrder: ReadonlySet<TrackId>;
  private readonly sections: ReadonlyArray<StoreFavoriteSetSection>;
  private readonly pendingAdded: ReadonlyArray<TrackId>;
  private readonly pendingRemoved: ReadonlySet<TrackId>;
  private readonly pendingAddedSet: ReadonlySet<TrackId>;
  private ordered: Set<TrackId> | null = null;

  constructor(args: {
    readonly primaryRemoteEnvId: EnvironmentId | null;
    readonly localOrder: ReadonlySet<TrackId>;
    readonly sections: ReadonlyArray<StoreFavoriteSetSection>;
    readonly pendingFavorites: Readonly<Record<string, boolean>>;
    readonly size: number;
  }) {
    this.primaryRemoteEnvId = args.primaryRemoteEnvId;
    this.localOrder = args.localOrder;
    this.sections = args.sections;
    const pendingAdded: Array<TrackId> = [];
    const pendingRemoved = new Set<TrackId>();
    for (const [key, favorite] of Object.entries(args.pendingFavorites)) {
      if (favorite) pendingAdded.push(key as TrackId);
      else pendingRemoved.add(key as TrackId);
    }
    this.pendingAdded = pendingAdded;
    this.pendingRemoved = pendingRemoved;
    this.pendingAddedSet = new Set(pendingAdded);
    this.size = args.size;
  }

  has(id: TrackId): boolean {
    if (this.pendingAddedSet.has(id)) return true;
    if (this.pendingRemoved.has(id)) return false;
    if (this.localOrder.has(id)) return true;
    for (const section of this.sections) {
      const rawId = rawFavoriteIdForSessionScoped(id, section.id, this.primaryRemoteEnvId);
      if (rawId !== null && section.order.has(rawId)) return true;
    }
    return false;
  }

  materialize(): Set<TrackId> {
    if (this.ordered !== null) return this.ordered;
    const result = new Set<TrackId>();
    for (const id of this.localOrder) {
      if (!this.pendingRemoved.has(id)) result.add(id);
    }
    for (const section of this.sections) {
      for (const rawId of section.order) {
        const scopedId = scopedTrackIdForEnvironment(section.id, rawId, this.primaryRemoteEnvId);
        if (this.pendingRemoved.has(scopedId)) continue;
        result.add(scopedId);
      }
    }
    for (const id of this.pendingAdded) result.add(id);
    this.ordered = result;
    return result;
  }

  forEach(
    callbackfn: (value: TrackId, value2: TrackId, set: ReadonlySet<TrackId>) => void,
    thisArg?: unknown,
  ): void {
    for (const value of this.materialize()) {
      callbackfn.call(thisArg, value, value, this);
    }
  }

  entries(): SetIterator<[TrackId, TrackId]> {
    return this.materialize().entries();
  }

  keys(): SetIterator<TrackId> {
    return this.materialize().keys();
  }

  values(): SetIterator<TrackId> {
    return this.materialize().values();
  }

  [Symbol.iterator](): SetIterator<TrackId> {
    return this.materialize().values();
  }

  union<U>(other: ReadonlySetLike<U>): Set<TrackId | U> {
    const result = new Set<TrackId | U>(this.materialize());
    iterateSetLike(other, (value) => result.add(value));
    return result;
  }

  intersection<U>(other: ReadonlySetLike<U>): Set<TrackId & U> {
    const result = new Set<TrackId & U>();
    for (const value of this.materialize()) {
      if (other.has(value as unknown as U)) result.add(value as TrackId & U);
    }
    return result;
  }

  difference<U>(other: ReadonlySetLike<U>): Set<TrackId> {
    const result = new Set<TrackId>();
    for (const value of this.materialize()) {
      if (!other.has(value as unknown as U)) result.add(value);
    }
    return result;
  }

  symmetricDifference<U>(other: ReadonlySetLike<U>): Set<TrackId | U> {
    const result = new Set<TrackId | U>(this.materialize());
    iterateSetLike(other, (value) => {
      if (this.has(value as unknown as TrackId)) result.delete(value);
      else result.add(value);
    });
    return result;
  }

  isSubsetOf(other: ReadonlySetLike<unknown>): boolean {
    for (const value of this.materialize()) {
      if (!other.has(value)) return false;
    }
    return true;
  }

  isSupersetOf(other: ReadonlySetLike<unknown>): boolean {
    let result = true;
    iterateSetLike(other, (value) => {
      if (!this.has(value as TrackId)) result = false;
    });
    return result;
  }

  isDisjointFrom(other: ReadonlySetLike<unknown>): boolean {
    for (const value of this.materialize()) {
      if (other.has(value)) return false;
    }
    return true;
  }
}

export interface MultiSessionFavoriteSection {
  readonly id: EnvironmentId;
  readonly order: ReadonlySet<TrackId>;
  readonly pendingAdded: ReadonlyArray<TrackId>;
  readonly pendingRemoved: ReadonlySet<TrackId>;
  readonly pendingAddedSet: ReadonlySet<TrackId>;
}

export class MultiSessionFavoriteSet implements ReadonlySet<TrackId> {
  readonly size: number;
  private readonly primaryRemoteEnvId: EnvironmentId | null;
  private readonly localOrder: ReadonlySet<TrackId>;
  private readonly sections: ReadonlyArray<MultiSessionFavoriteSection>;
  private readonly virtualIds: ReadonlyArray<TrackId>;
  private readonly virtualSet: ReadonlySet<TrackId>;
  private ordered: Set<TrackId> | null = null;

  constructor(args: {
    readonly primaryRemoteEnvId: EnvironmentId | null;
    readonly localOrder: ReadonlySet<TrackId>;
    readonly sections: ReadonlyArray<MultiSessionFavoriteSection>;
    readonly virtualIds: ReadonlyArray<TrackId>;
    readonly size: number;
  }) {
    this.primaryRemoteEnvId = args.primaryRemoteEnvId;
    this.localOrder = args.localOrder;
    this.sections = args.sections;
    this.virtualIds = args.virtualIds;
    this.virtualSet = new Set(args.virtualIds);
    this.size = args.size;
  }

  has(id: TrackId): boolean {
    if (this.localOrder.has(id) || this.virtualSet.has(id)) return true;
    for (const section of this.sections) {
      const rawId = rawFavoriteIdForSessionScoped(id, section.id, this.primaryRemoteEnvId);
      if (rawId === null) continue;
      if (section.pendingRemoved.has(rawId)) continue;
      if (section.pendingAddedSet.has(rawId) || section.order.has(rawId)) return true;
    }
    return false;
  }

  materialize(): Set<TrackId> {
    if (this.ordered !== null) return this.ordered;
    const result = new Set<TrackId>();
    for (const id of this.localOrder) result.add(id);
    for (const section of this.sections) {
      for (const rawId of section.pendingAdded) {
        result.add(scopedTrackIdForEnvironment(section.id, rawId, this.primaryRemoteEnvId));
      }
      for (const rawId of section.order) {
        if (section.pendingRemoved.has(rawId)) continue;
        result.add(scopedTrackIdForEnvironment(section.id, rawId, this.primaryRemoteEnvId));
      }
    }
    for (const id of this.virtualIds) result.add(id);
    this.ordered = result;
    return result;
  }

  forEach(
    callbackfn: (value: TrackId, value2: TrackId, set: ReadonlySet<TrackId>) => void,
    thisArg?: unknown,
  ): void {
    for (const value of this.materialize()) {
      callbackfn.call(thisArg, value, value, this);
    }
  }

  entries(): SetIterator<[TrackId, TrackId]> {
    return this.materialize().entries();
  }

  keys(): SetIterator<TrackId> {
    return this.materialize().keys();
  }

  values(): SetIterator<TrackId> {
    return this.materialize().values();
  }

  [Symbol.iterator](): SetIterator<TrackId> {
    return this.materialize().values();
  }

  union<U>(other: ReadonlySetLike<U>): Set<TrackId | U> {
    const result = new Set<TrackId | U>(this.materialize());
    iterateSetLike(other, (value) => result.add(value));
    return result;
  }

  intersection<U>(other: ReadonlySetLike<U>): Set<TrackId & U> {
    const result = new Set<TrackId & U>();
    for (const value of this.materialize()) {
      if (other.has(value as unknown as U)) result.add(value as TrackId & U);
    }
    return result;
  }

  difference<U>(other: ReadonlySetLike<U>): Set<TrackId> {
    const result = new Set<TrackId>();
    for (const value of this.materialize()) {
      if (!other.has(value as unknown as U)) result.add(value);
    }
    return result;
  }

  symmetricDifference<U>(other: ReadonlySetLike<U>): Set<TrackId | U> {
    const result = new Set<TrackId | U>(this.materialize());
    iterateSetLike(other, (value) => {
      if (this.has(value as unknown as TrackId)) result.delete(value);
      else result.add(value);
    });
    return result;
  }

  isSubsetOf(other: ReadonlySetLike<unknown>): boolean {
    for (const value of this.materialize()) {
      if (!other.has(value)) return false;
    }
    return true;
  }

  isSupersetOf(other: ReadonlySetLike<unknown>): boolean {
    let result = true;
    iterateSetLike(other, (value) => {
      if (!this.has(value as TrackId)) result = false;
    });
    return result;
  }

  isDisjointFrom(other: ReadonlySetLike<unknown>): boolean {
    for (const value of this.materialize()) {
      if (other.has(value)) return false;
    }
    return true;
  }
}

export const MAP_DELETED = Symbol("map-deleted");
export type MapChange<V> = V | typeof MAP_DELETED;

class ImmutableDeltaMap<K, V> implements ReadonlyMap<K, V> {
  readonly size: number;
  readonly depth: number;
  readonly base: ReadonlyMap<K, V>;
  readonly changes: ReadonlyMap<K, MapChange<V>>;

  constructor(
    base: ReadonlyMap<K, V>,
    changes: ReadonlyMap<K, MapChange<V>>,
    depth: number,
    size: number,
  ) {
    this.base = base;
    this.changes = changes;
    this.depth = depth;
    this.size = size;
  }

  get(key: K): V | undefined {
    let node: ReadonlyMap<K, V> | ImmutableDeltaMap<K, V> = this;
    while (node instanceof ImmutableDeltaMap) {
      if (node.changes.has(key)) {
        const value = node.changes.get(key)!;
        return value === MAP_DELETED ? undefined : (value as V);
      }
      node = node.base;
    }
    return node.get(key);
  }

  has(key: K): boolean {
    let node: ReadonlyMap<K, V> | ImmutableDeltaMap<K, V> = this;
    while (node instanceof ImmutableDeltaMap) {
      if (node.changes.has(key)) return node.changes.get(key) !== MAP_DELETED;
      node = node.base;
    }
    return node.has(key);
  }

  private materialize(): Map<K, V> {
    const chain: Array<ReadonlyMap<K, MapChange<V>>> = [];
    let node: ReadonlyMap<K, V> | ImmutableDeltaMap<K, V> = this;
    while (node instanceof ImmutableDeltaMap) {
      chain.push(node.changes);
      node = node.base;
    }
    const result = new Map<K, V>(node);
    for (let index = chain.length - 1; index >= 0; index -= 1) {
      for (const [key, value] of chain[index]!) {
        if (value === MAP_DELETED) result.delete(key);
        else result.set(key, value as V);
      }
    }
    return result;
  }

  entries(): MapIterator<[K, V]> {
    return this.materialize().entries();
  }

  keys(): MapIterator<K> {
    return this.materialize().keys();
  }

  values(): MapIterator<V> {
    return this.materialize().values();
  }

  [Symbol.iterator](): MapIterator<[K, V]> {
    return this.materialize().entries();
  }

  forEach(callbackfn: (value: V, key: K, map: ReadonlyMap<K, V>) => void, thisArg?: unknown): void {
    for (const [key, value] of this.materialize()) {
      callbackfn.call(thisArg, value, key, this);
    }
  }
}

export const mapWithChanges = <K, V>(
  base: ReadonlyMap<K, V>,
  changes: ReadonlyMap<K, MapChange<V>> | null,
): ReadonlyMap<K, V> => {
  if (changes === null || changes.size === 0) return base;
  let root: ReadonlyMap<K, V> = base;
  let net: ReadonlyMap<K, MapChange<V>> = changes;
  if (base instanceof ImmutableDeltaMap && base.depth >= MAP_FLATTEN_DEPTH) {
    // Collapse the overlay chain into one delta relative to the root instead of copying
    // the whole map. This keeps lookup depth bounded and edit cost amortized O(1).
    const chain: Array<ReadonlyMap<K, MapChange<V>>> = [changes];
    let node: ReadonlyMap<K, V> | ImmutableDeltaMap<K, V> = base;
    while (node instanceof ImmutableDeltaMap) {
      chain.push(node.changes);
      node = node.base;
    }
    root = node;
    const combined = new Map<K, MapChange<V>>();
    for (let index = chain.length - 1; index >= 0; index -= 1) {
      for (const [key, value] of chain[index]!) combined.set(key, value);
    }
    net = combined;
  }
  let size = root.size;
  for (const [key, value] of net) {
    const existed = root.has(key);
    if (value === MAP_DELETED) {
      if (existed) size -= 1;
    } else if (!existed) {
      size += 1;
    }
  }
  if (net.size >= Math.max(64, root.size >> 2)) {
    const flattened = new Map<K, V>(root);
    for (const [key, value] of net) {
      if (value === MAP_DELETED) flattened.delete(key);
      else flattened.set(key, value as V);
    }
    return flattened;
  }
  const depth = root instanceof ImmutableDeltaMap ? root.depth + 1 : 1;
  return new ImmutableDeltaMap(root, net, depth, size);
};
