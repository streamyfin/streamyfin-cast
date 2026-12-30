import { beforeEach, describe, expect, test, vi } from 'vitest';
import vectors from '../../__tests__/fixtures/queue-edit.json';
import type { BusMessage, DataMessage } from '../../types/global';

const NAMESPACE = 'urn:x-cast:com.connectsdk';
const SENDER = 'sender-1';

const mocks = vi.hoisted(() => ({
    // Every message the receiver sent, in order, with the sender it went to.
    sent: [] as { message: BusMessage; senderId: string | undefined }[]
}));

// vi.mock is hoisted above the imports. The real modules start the receiver
// on import, which needs a DOM and the cast framework; the queue only needs
// what they export.
vi.mock('../../helpers', () => ({
    broadcastConnectionErrorMessage: vi.fn(),
    broadcastToMessageBus: (message: BusMessage): void => {
        mocks.sent.push({ message, senderId: window.senderId });
    },
    createStreamInfo: vi.fn(),
    getPlayerStartTime: vi.fn(),
    getReportingParams: (): object => ({}),
    TicksPerSecond: 10000000
}));
vi.mock('../maincontroller', () => ({
    instantMix: vi.fn(),
    onStopPlayerBeforePlaybackDone: (): Promise<void> => Promise.resolve(),
    seek: vi.fn(),
    setAudioStreamIndex: vi.fn(),
    setSubtitleStreamIndex: vi.fn(),
    shuffle: vi.fn(),
    translateItems: vi.fn()
}));
vi.mock('../jellyfinActions', () => ({
    getLiveStream: vi.fn(),
    getPlaybackInfo: vi.fn(),
    load: vi.fn(),
    reportPlaybackProgress: vi.fn(),
    stopPingInterval: vi.fn()
}));
vi.mock('../documentManager', () => ({ DocumentManager: {} }));
vi.mock('../deviceprofileBuilder', () => ({ getDeviceProfile: vi.fn() }));

type Case = (typeof vectors.cases)[number];
type Published = Extract<BusMessage['data'], { items: unknown }>;

/**
 * The modules, fresh: the version starts over with each.
 * @returns the command handler and the playback manager, a player set
 */
async function load(): Promise<{
    CommandHandler: typeof import('../commandHandler').CommandHandler;
    PlaybackManager: typeof import('../playbackManager').PlaybackManager;
}> {
    const { CommandHandler } = await import('../commandHandler');
    const { PlaybackManager } = await import('../playbackManager');

    PlaybackManager.setPlayerManager({
        getPlayerState: (): string => 'PLAYING',
        stop: vi.fn()
    } as unknown as framework.PlayerManager);

    return { CommandHandler, PlaybackManager };
}

/**
 * The queue last published.
 * @returns its data
 */
function lastPublished(): Published {
    const queues = mocks.sent.filter((s) => s.message.type === 'queue');
    const published = queues[queues.length - 1];

    if (!published) {
        throw new Error('no queue published');
    }

    return published.message.data as Published;
}

/**
 * A request as a sender sends it.
 * @param command - the command
 * @param options - its options
 * @returns the message
 */
const messageOf = (command: string, options: object): DataMessage =>
    ({ command, options }) as unknown as DataMessage;

/**
 * The first case of the copy the receiver refuses.
 * @returns the case
 */
function refusedCase(): Case {
    const found = vectors.cases.find((c) => c.expected.length === 2);

    if (!found) {
        throw new Error('no refused case');
    }

    return found;
}

/**
 * Loads the queue a case starts from. The receiver counts its own versions:
 * the copy's are read as offsets from the one its load published.
 * @param testCase - the case
 * @returns the command handler, and the case's versions as this receiver's
 */
async function holding(testCase: Case): Promise<{
    CommandHandler: typeof import('../commandHandler').CommandHandler;
    version: (copied: number) => number;
}> {
    const { CommandHandler, PlaybackManager } = await load();
    const { queue } = testCase.input;

    await PlaybackManager.playFromOptions({
        items: queue.items.map((item) => ({ Id: item.id })),
        startIndex: queue.index
    });

    const loaded = lastPublished().version;

    mocks.sent.length = 0;

    return {
        CommandHandler,
        version: (copied: number): number => loaded + copied - queue.version
    };
}

beforeEach(() => {
    vi.resetModules();
    mocks.sent.length = 0;
    // @ts-expect-error cast is defined globally by the framework, replaced here.
    global.cast = {
        framework: {
            messages: { PlayerState: {} }
        }
    };
    global.window = {
        castReceiverContext: {
            sendCustomMessage: (
                namespace: string,
                senderId: string | undefined,
                message: BusMessage
            ): void => {
                expect(namespace).toBe(NAMESPACE);
                mocks.sent.push({ message, senderId });
            }
        },
        // The sender whose message is handled.
        senderId: SENDER
    } as unknown as Window & typeof globalThis;
});

describe('the copy', () => {
    test.each(vectors.cases.map((c) => [c.name, c] as const))(
        '%s',
        async (_name, testCase) => {
            const { CommandHandler, version } = await holding(testCase);
            const { request } = testCase.input;
            const options = request.options as { baseVersion?: number };
            const sent =
                options.baseVersion === undefined
                    ? options
                    : { ...options, baseVersion: version(options.baseVersion) };

            CommandHandler.processMessage(
                messageOf(request.command, sent),
                request.command
            );

            expect(mocks.sent.map((s) => s.message)).toEqual(
                testCase.expected.map((message) => ({
                    ...message,
                    data: {
                        ...message.data,
                        version: version(message.data.version)
                    }
                }))
            );
        }
    );

    test('a refusal goes to the sender that asked, the queue to every sender', async () => {
        const { CommandHandler } = await holding(refusedCase());

        CommandHandler.processMessage(
            messageOf('QueueRemove', { baseVersion: -1, id: 'a', index: 0 }),
            'QueueRemove'
        );

        // No sender id is a broadcast: a second phone shows the same queue.
        expect(mocks.sent.map((s) => [s.message.type, s.senderId])).toEqual([
            ['queueRejected', SENDER],
            ['queue', undefined]
        ]);
    });
});

describe('the queue is published', () => {
    test('after a load, to every sender', async () => {
        const { PlaybackManager } = await load();

        await PlaybackManager.playFromOptions({
            items: [{ Id: 'a' }, { Id: 'b' }],
            startIndex: 1
        });

        expect(mocks.sent).toEqual([
            {
                message: {
                    data: {
                        index: 1,
                        items: [{ id: 'a' }, { id: 'b' }],
                        version: 1
                    },
                    type: 'queue'
                },
                senderId: undefined
            }
        ]);
    });

    test('after PlayNext or PlayLast, which append and change the version', async () => {
        const { PlaybackManager } = await load();

        await PlaybackManager.playFromOptions({
            items: [{ Id: 'a' }, { Id: 'b' }]
        });
        PlaybackManager.enqueue([{ Id: 'c' }, { Id: 'd' }]);

        expect(lastPublished()).toEqual({
            index: 0,
            items: [{ id: 'a' }, { id: 'b' }, { id: 'c' }, { id: 'd' }],
            version: 2
        });
        expect(mocks.sent).toHaveLength(2);
    });

    test('when the next item plays, under the same version', async () => {
        const { PlaybackManager } = await load();

        await PlaybackManager.playFromOptions({
            items: [{ Id: 'a' }, { Id: 'b' }]
        });
        PlaybackManager.playNextItem();

        expect(lastPublished()).toEqual({
            index: 1,
            items: [{ id: 'a' }, { id: 'b' }],
            version: 1
        });
    });

    test('when the queue is over, empty, under a new version', async () => {
        const { PlaybackManager } = await load();

        await PlaybackManager.playFromOptions({ items: [{ Id: 'a' }] });
        PlaybackManager.resetPlaylist();

        expect(lastPublished()).toEqual({ index: -1, items: [], version: 2 });
    });

    test('not before the receiver has a sender', async () => {
        await load();

        expect(mocks.sent).toEqual([]);
    });
});

describe('an edit is refused with range', () => {
    const refused = async (
        start: { ids: string[]; index: number },
        command: string,
        options: object
    ): Promise<BusMessage[]> => {
        const { CommandHandler, PlaybackManager } = await load();

        await PlaybackManager.playFromOptions({
            items: start.ids.map((id) => ({ Id: id })),
            startIndex: start.index
        });

        const { version } = lastPublished();

        mocks.sent.length = 0;
        CommandHandler.processMessage(
            messageOf(command, { baseVersion: version, ...options }),
            command
        );

        return mocks.sent.map((s) => s.message);
    };

    test.each([
        ['an insert of nothing', 'QueueInsertNext', { items: [] }],
        ['an insert of an item with no id', 'QueueInsertNext', { items: [{}] }],
        // A container plays through children picked when it is translated,
        // which an edit is not: the receiver would try to play it as it is.
        [
            'an insert of a folder',
            'QueueInsertNext',
            { items: [{ Id: 'x', IsFolder: true, Type: 'MusicAlbum' }] }
        ],
        [
            'an insert of a playlist',
            'QueueInsertNext',
            { items: [{ Id: 'x', IsFolder: false, Type: 'Playlist' }] }
        ],
        ['a remove past the end', 'QueueRemove', { id: 'a', index: 2 }],
        ['a remove at no index', 'QueueRemove', { id: 'b' }],
        ['a move past the end', 'QueueMove', { from: 1, id: 'b', to: 2 }],
        ['a move from no index', 'QueueMove', { id: 'b', to: 0 }]
    ])('%s', async (_name, command, options) => {
        expect(
            await refused({ ids: ['a', 'b'], index: 0 }, command, options)
        ).toEqual([
            { data: { reason: 'range', version: 1 }, type: 'queueRejected' },
            {
                data: {
                    index: 0,
                    items: [{ id: 'a' }, { id: 'b' }],
                    version: 1
                },
                type: 'queue'
            }
        ]);
    });

    test('an insert with nothing playing', async () => {
        const { CommandHandler } = await load();

        CommandHandler.processMessage(
            messageOf('QueueInsertNext', {
                baseVersion: 0,
                items: [{ Id: 'a' }]
            }),
            'QueueInsertNext'
        );

        expect(mocks.sent.map((s) => s.message.type)).toEqual([
            'queueRejected',
            'queue'
        ]);
    });
});

test('the current item moved keeps playing at its new place', async () => {
    const { CommandHandler, PlaybackManager } = await load();

    await PlaybackManager.playFromOptions({
        items: [{ Id: 'a' }, { Id: 'b' }, { Id: 'c' }],
        startIndex: 0
    });
    CommandHandler.processMessage(
        messageOf('QueueMove', { baseVersion: 1, from: 0, id: 'a', to: 2 }),
        'QueueMove'
    );

    expect(lastPublished()).toEqual({
        index: 2,
        items: [{ id: 'b' }, { id: 'c' }, { id: 'a' }],
        version: 2
    });
    expect(PlaybackManager.hasNextItem()).toBe(false);
});

test('the receiver announces the queue edits', async () => {
    const { Capabilities } = await import('../capabilities');

    expect(Capabilities.getFeatures()).toHaveProperty('queueEdit', {});
});
