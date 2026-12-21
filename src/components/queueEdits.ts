import type { BaseItemDto } from '@jellyfin/sdk/lib/generated-client';
import { broadcastToMessageBus } from '../helpers';
import type {
    BusMessage,
    QueueEditRequest,
    QueueRejectedData
} from '../types/global';

const NAMESPACE = 'urn:x-cast:com.connectsdk';

/** The queue the receiver plays through, and the place of the item playing. */
export interface QueueState {
    items: BaseItemDto[];
    index: number;
}

// Played through children picked when a PlayNow or PlayLast translates them.
const CONTAINER_TYPES = new Set(['MusicArtist', 'MusicGenre', 'Playlist']);

/**
 * Whether an edit can put this item in the queue: one with an id that plays
 * as it is. A container is refused, as nothing translates it into its
 * children here.
 * @param item - an item a sender sent
 * @returns true for an item that plays as it is
 */
const isPlayable = (item: BaseItemDto | undefined): boolean =>
    typeof item?.Id === 'string' &&
    item.IsFolder !== true &&
    !CONTAINER_TYPES.has(item.Type ?? '');

/**
 * Whether a value names a place in a list of this length.
 * @param value - the place a sender gave
 * @param length - length of the list
 * @returns true for an integer within it
 */
const isPlace = (value: unknown, length: number): value is number =>
    Number.isInteger(value) &&
    (value as number) >= 0 &&
    (value as number) < length;

/**
 * Apply an edit a sender asks for. An edit only touches what it names: the
 * item playing stays the one playing, and its index follows it. One that
 * names no place of the queue, or an item that is not at the place given,
 * changes nothing, and so does an insert of an item that is no track.
 * @param queue - the queue as it is
 * @param command - QueueInsertNext, QueueRemove or QueueMove
 * @param options - what the edit names
 * @returns the queue edited, or 'range' when the edit names no such place
 */
export function applyQueueEdit(
    queue: QueueState,
    command: string,
    options: QueueEditRequest
): QueueState | 'range' {
    const { index, items } = queue;
    const current = items[index];

    if (!isPlace(index, items.length)) {
        return 'range';
    }

    switch (command) {
        case 'QueueInsertNext': {
            const added = options.items;

            if (
                !Array.isArray(added) ||
                added.length === 0 ||
                !added.every(isPlayable)
            ) {
                return 'range';
            }

            return {
                index,
                items: [
                    ...items.slice(0, index + 1),
                    ...added,
                    ...items.slice(index + 1)
                ]
            };
        }
        case 'QueueRemove': {
            const at = options.index;

            // The item playing goes with a skip, not an edit.
            if (
                !isPlace(at, items.length) ||
                at === index ||
                items[at].Id !== options.id
            ) {
                return 'range';
            }

            return {
                index: at < index ? index - 1 : index,
                items: items.filter((_, place) => place !== at)
            };
        }
        case 'QueueMove': {
            const { from, to } = options;

            if (
                !isPlace(from, items.length) ||
                !isPlace(to, items.length) ||
                items[from].Id !== options.id
            ) {
                return 'range';
            }

            const moved = [...items];

            moved.splice(to, 0, ...moved.splice(from, 1));

            return { index: moved.indexOf(current), items: moved };
        }
        default:
            return 'range';
    }
}

/**
 * Tell every sender the queue: a second phone on the same TV shows the same
 * one. Items go by id alone, which the senders hold already.
 * @param version - the version of the items
 * @param queue - the queue
 */
export function publishQueue(version: number, queue: QueueState): void {
    const message: BusMessage = {
        data: {
            index: queue.index,
            items: queue.items.map((item) => ({ id: item.Id ?? '' })),
            version
        },
        type: 'queue'
    };

    // An undefined sender id is a broadcast.
    window.castReceiverContext.sendCustomMessage(NAMESPACE, undefined, message);
}

/**
 * Tell the sender that asked that its edit was not applied. The queue goes
 * out after it, for the sender to follow.
 * @param version - the version the receiver holds
 * @param reason - stale: computed on another version; range: names no such place
 */
export function rejectQueueEdit(
    version: number,
    reason: QueueRejectedData['reason']
): void {
    broadcastToMessageBus({
        data: { reason, version },
        type: 'queueRejected'
    });
}
