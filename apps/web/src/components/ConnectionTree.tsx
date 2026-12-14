import { useCallback, useState, type DragEvent } from 'react';
import {
  ChevronRight,
  Pencil,
  Plus,
  Trash2,
} from '../icons';
import type { ConnectionCollection, ConnectionProfile } from '@tiger-database-studio/contracts';

import DatabaseExplorer, { type DatabaseExplorerProps } from './DatabaseExplorer';
import { COLLECTION_DRAG_TYPE, CONNECTION_DRAG_TYPE } from '../lib/dragTypes';
import type { MenuEntry } from '../lib/menu';
import { readStorage, writeStorage } from '../lib/storage';
import ContextMenu from './ContextMenu';

const COLLAPSED_KEY = 'tiger.collapsedCollections';
const UNGROUPED = 'ungrouped';

interface ConnectionTreeProps
  extends Omit<DatabaseExplorerProps, 'connections'> {
  collections: ConnectionCollection[];
  /** Connections filtered by the search. */
  connections: ConnectionProfile[];
  /** While searching, empty collections are hidden and all others shown expanded. */
  searching: boolean;
  onAddConnection: (collectionId: string | null) => void;
  onEditCollection: (collection: ConnectionCollection) => void;
  onDeleteCollection: (collection: ConnectionCollection) => void;
  onMoveConnection: (connectionId: string, collectionId: string | null) => void;
  onReorderCollections: (orderedIds: string[]) => void;
  /** Creates a new collection and moves the connection into it. */
  onNewCollectionFor: (connectionId: string) => void;
  /** Opens the export dialog with the collection's connections selected. */
  onExportCollection?: (collectionId: string) => void;
}

const hasType = (event: DragEvent, type: string) =>
  event.dataTransfer.types.includes(type);

const headerAction = 'rounded p-1 text-(--c-858d9b) hover:bg-white/10';

/**
 * Groups connections by collection. Connections are moved between collections
 * by dragging; collection headers are reordered by dragging.
 */
export default function ConnectionTree({
  collections,
  connections,
  searching,
  onAddConnection,
  onEditCollection,
  onDeleteCollection,
  onMoveConnection,
  onReorderCollections,
  onNewCollectionFor,
  onExportCollection,
  ...props
}: ConnectionTreeProps) {
  const explorerProps = { ...props, collections, onMoveConnection, onNewCollectionFor };
  const [menu, setMenu] = useState<{ x: number; y: number; items: MenuEntry[] } | null>(
    null,
  );
  const closeMenu = useCallback(() => setMenu(null), []);
  const [collapsed, setCollapsed] = useState<Set<string>>(
    () => new Set(readStorage<string[]>(COLLAPSED_KEY, [])),
  );
  const [dropTarget, setDropTarget] = useState<string | null>(null);

  // Reveal in Explorer: open the collection that holds the connection.
  const revealCollection = props.reveal
    ? (connections.find((connection) => connection.id === props.reveal?.connectionId)?.collection_id ?? null)
    : null;
  const [revealApplied, setRevealApplied] = useState<number | null>(null);
  if (props.reveal && revealApplied !== props.reveal.nonce) {
    setRevealApplied(props.reveal.nonce);
    if (revealCollection && collapsed.has(revealCollection)) {
      const next = new Set(collapsed);
      next.delete(revealCollection);
      writeStorage(COLLAPSED_KEY, [...next]);
      setCollapsed(next);
    }
  }

  const toggle = (id: string) =>
    setCollapsed((previous) => {
      const next = new Set(previous);
      if (next.has(id)) next.delete(id);
      else next.add(id);
      writeStorage(COLLAPSED_KEY, [...next]);
      return next;
    });

  // Connections whose collection no longer exists (deleted) count as ungrouped.
  const knownIds = new Set(collections.map((collection) => collection.id));
  const byCollection = new Map<string, ConnectionProfile[]>();

  for (const connection of connections) {
    const key =
      connection.collection_id && knownIds.has(connection.collection_id)
        ? connection.collection_id
        : UNGROUPED;
    byCollection.set(key, [...(byCollection.get(key) ?? []), connection]);
  }

  const ungrouped = byCollection.get(UNGROUPED) ?? [];

  // Without collections, the old flat list view.
  if (collections.length === 0) {
    return <DatabaseExplorer connections={ungrouped} {...explorerProps} />;
  }

  /** Drop target behavior for a collection (or ungrouped). */
  const dropProps = (target: string) => ({
    onDragOver: (event: DragEvent) => {
      if (!hasType(event, CONNECTION_DRAG_TYPE)) return;
      event.preventDefault();
      event.dataTransfer.dropEffect = 'move';
      if (dropTarget !== target) setDropTarget(target);
    },
    onDragLeave: (event: DragEvent) => {
      if (!event.currentTarget.contains(event.relatedTarget as Node | null)) {
        setDropTarget((current) => (current === target ? null : current));
      }
    },
    onDrop: (event: DragEvent) => {
      const connectionId = event.dataTransfer.getData(CONNECTION_DRAG_TYPE);
      setDropTarget(null);
      if (!connectionId) return;
      event.preventDefault();

      const collectionId = target === UNGROUPED ? null : target;
      const connection = connections.find((item) => item.id === connectionId);

      if (connection && (connection.collection_id ?? null) !== collectionId) {
        onMoveConnection(connectionId, collectionId);
      }
    },
  });

  const reorderBefore = (draggedId: string, targetId: string) => {
    if (draggedId === targetId) return;

    const ids = collections.map((collection) => collection.id).filter((id) => id !== draggedId);
    ids.splice(ids.indexOf(targetId), 0, draggedId);
    onReorderCollections(ids);
  };

  const collectionMenu = (collection: ConnectionCollection, open: boolean): MenuEntry[] => {
    const index = collections.findIndex((item) => item.id === collection.id);
    const move = (offset: number) => {
      const ids = collections.map((item) => item.id);
      const [id] = ids.splice(index, 1);
      ids.splice(index + offset, 0, id);
      onReorderCollections(ids);
    };

    return [
      { label: 'New Connection Here…', onSelect: () => onAddConnection(collection.id) },
      { separator: true },
      {
        label: open ? 'Collapse' : 'Expand',
        disabled: searching,
        onSelect: () => toggle(collection.id),
      },
      { label: 'Move Up', disabled: index <= 0, onSelect: () => move(-1) },
      {
        label: 'Move Down',
        disabled: index < 0 || index >= collections.length - 1,
        onSelect: () => move(1),
      },
      { separator: true },
      { label: 'Edit Collection…', onSelect: () => onEditCollection(collection) },
      ...(onExportCollection
        ? [{ label: 'Export Collection…', onSelect: () => onExportCollection(collection.id) }]
        : []),
      { label: 'Delete Collection…', onSelect: () => onDeleteCollection(collection) },
    ];
  };

  const visibleCollections = searching
    ? collections.filter((collection) => byCollection.has(collection.id))
    : collections;

  return (
    <div className="space-y-2">
      {menu && <ContextMenu x={menu.x} y={menu.y} items={menu.items} onClose={closeMenu} />}

      {visibleCollections.map((collection) => {
        const items = byCollection.get(collection.id) ?? [];
        const open = searching || !collapsed.has(collection.id);
        const isTarget = dropTarget === collection.id;
        const color = collection.color ?? 'var(--c-858d9b)';
        const connectedCount = items.filter((item) => props.openConnections.has(item.id)).length;

        return (
          <section
            key={collection.id}
            aria-label={collection.name}
            {...dropProps(collection.id)}
            className={`rounded-lg transition-colors ${
              isTarget ? 'bg-blue-500/10 ring-1 ring-blue-500/40' : ''
            }`}
          >
            <div
              draggable
              onDragStart={(event) => {
                event.dataTransfer.setData(COLLECTION_DRAG_TYPE, collection.id);
                event.dataTransfer.effectAllowed = 'move';
              }}
              onDragOver={(event) => {
                if (hasType(event, COLLECTION_DRAG_TYPE)) {
                  event.preventDefault();
                  event.dataTransfer.dropEffect = 'move';
                }
              }}
              onDrop={(event) => {
                const draggedId = event.dataTransfer.getData(COLLECTION_DRAG_TYPE);
                if (!draggedId) return;
                event.preventDefault();
                event.stopPropagation();
                reorderBefore(draggedId, collection.id);
              }}
              onContextMenu={(event) => {
                event.preventDefault();
                setMenu({
                  x: event.clientX,
                  y: event.clientY,
                  items: collectionMenu(collection, open),
                });
              }}
              className="group/collection relative flex items-center rounded-md hover:bg-white/[0.04]"
            >
              <button
                type="button"
                onClick={() => toggle(collection.id)}
                aria-expanded={open}
                title={open ? 'Collapse collection' : 'Expand collection'}
                className="flex h-7 min-w-0 flex-1 items-center gap-2 px-2 text-left"
              >
                <span
                  aria-hidden
                  className="size-2.5 shrink-0 rounded-[3px]"
                  style={{ background: color, boxShadow: `0 0 0 3px color-mix(in srgb, ${color} 22%, transparent)` }}
                />
                <span className="truncate text-[10.5px] font-semibold uppercase tracking-[0.08em] text-(--c-9ca3af)">
                  {collection.name}
                </span>
                <span className="shrink-0 text-[10px] tabular-nums text-(--c-626b7a)">
                  {connectedCount > 0 ? `${connectedCount}/${items.length}` : items.length}
                </span>
                <ChevronRight
                  size={12}
                  className={`ml-auto shrink-0 text-(--c-626b7a) transition-transform ${open ? 'rotate-90' : ''}`}
                />
              </button>

              <div className="pointer-events-none absolute right-6 top-1/2 flex -translate-y-1/2 items-center gap-0.5 opacity-0 transition-opacity group-hover/collection:pointer-events-auto group-hover/collection:opacity-100 focus-within:pointer-events-auto focus-within:opacity-100">
                <button
                  type="button"
                  title="New connection in this collection"
                  onClick={() => onAddConnection(collection.id)}
                  className={`${headerAction} hover:text-emerald-400`}
                >
                  <Plus size={13} />
                </button>
                <button
                  type="button"
                  title="Edit collection"
                  onClick={() => onEditCollection(collection)}
                  className={`${headerAction} hover:text-blue-400`}
                >
                  <Pencil size={12} />
                </button>
                <button
                  type="button"
                  title="Delete collection"
                  onClick={() => onDeleteCollection(collection)}
                  className={`${headerAction} hover:text-red-400`}
                >
                  <Trash2 size={12} />
                </button>
              </div>
            </div>

            {open && (
              <div className="relative mt-0.5 pl-2">
                <span
                  aria-hidden
                  className="absolute left-[11px] top-0 bottom-1 w-px"
                  style={{ background: `color-mix(in srgb, ${color} 35%, transparent)` }}
                />
                {items.length > 0 ? (
                  <DatabaseExplorer connections={items} {...explorerProps} />
                ) : (
                  <p className="px-3 py-2 text-[10.5px] text-(--c-626b7a)">
                    Drag connections here
                  </p>
                )}
              </div>
            )}
          </section>
        );
      })}

      {(ungrouped.length > 0 || !searching) && (
        <section
          aria-label="Ungrouped connections"
          {...dropProps(UNGROUPED)}
          className={`rounded-lg transition-colors ${
            dropTarget === UNGROUPED ? 'bg-blue-500/10 ring-1 ring-blue-500/40' : ''
          }`}
        >
          <div className="flex h-7 items-center gap-2 px-2">
            <span aria-hidden className="size-2.5 shrink-0 rounded-[3px] border border-dashed border-(--c-4b5563)" />
            <span className="text-[10.5px] font-semibold uppercase tracking-[0.08em] text-(--c-737d8d)">
              Ungrouped
            </span>
            <span className="text-[10px] tabular-nums text-(--c-626b7a)">{ungrouped.length}</span>
          </div>
          {ungrouped.length > 0 ? (
            <div className="pl-2">
              <DatabaseExplorer connections={ungrouped} {...explorerProps} />
            </div>
          ) : (
            <p className="px-3 pb-2 text-[10.5px] text-(--c-626b7a)">
              Drop a connection here to remove it from its collection
            </p>
          )}
        </section>
      )}
    </div>
  );
}
