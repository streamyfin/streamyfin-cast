import { beforeEach, describe, expect, test, vi } from 'vitest';
import vectors from '../../__tests__/fixtures/playback-rate.json';
import type { BusMessage, DataMessage } from '../../types/global';
import type { PlaybackState } from '../playbackManager';

const LOAD_COMPLETE = 'PLAYER_LOAD_COMPLETE';
// The range the Cast framework takes for a rate.
const FRAMEWORK_RANGE = { max: 2, min: 0.5 };

const mocks = vi.hoisted(() => ({
    // Every message the receiver sent on its channel, in order.
    sent: [] as BusMessage[],
    // The server's answer to the items of a new queue: true gives them.
    server: Promise.resolve(true),
    /**
     * What translateItems, Shuffle and InstantMix do once the server answers:
     * the new queue replaces the one that plays, or nothing happens.
     * @param data - the message
     * @param data.options - its options, the items among them
     */
    async startQueue(data: { options: unknown }): Promise<void> {
        if (!(await mocks.server)) {
            return;
        }

        const { PlaybackManager } = await import('../playbackManager');

        await PlaybackManager.playFromOptions(
            data.options as Parameters<
                typeof PlaybackManager.playFromOptions
            >[0]
        );
    }
}));

// vi.mock is hoisted above the imports. The real modules start the receiver
// on import, which needs a DOM and the cast framework; the rate only needs
// what they export.
vi.mock('../../helpers', () => ({
    broadcastConnectionErrorMessage: vi.fn(),
    broadcastToMessageBus: vi.fn(),
    createStreamInfo: vi.fn(),
    getCurrentPositionTicks: (): number => 0,
    getPlayerStartTime: vi.fn(),
    getReportingParams: (): object => ({}),
    TicksPerSecond: 10000000
}));
vi.mock('../maincontroller', () => ({
    instantMix: (data: { options: unknown }): Promise<void> =>
        mocks.startQueue(data),
    onStopPlayerBeforePlaybackDone: (): Promise<void> => Promise.resolve(),
    seek: vi.fn(),
    setAudioStreamIndex: vi.fn(),
    setSubtitleStreamIndex: vi.fn(),
    shuffle: (data: { options: unknown }): Promise<void> =>
        mocks.startQueue(data),
    translateItems: async (
        data: { options: unknown },
        _options: unknown,
        method: string
    ): Promise<void> => {
        if (method !== 'PlayNext' && method !== 'PlayLast') {
            await mocks.startQueue(data);
        }
    }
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

type Media = Pick<PlaybackState, 'item' | 'mediaSource' | 'playMethod'>;
interface RateRequest {
    customData?: Record<string, unknown>;
    playbackRate?: number;
    relativePlaybackRate?: number;
    type: string;
}
type Case = (typeof vectors.cases)[number];

const NOTHING_LOADED: Media = {
    item: null,
    mediaSource: null,
    playMethod: undefined
};

/**
 * A case of the copy, by name.
 * @param name - name of the case
 * @returns the case
 */
function caseNamed(name: string): Case {
    const found = vectors.cases.find((c) => c.name === name);

    if (!found) {
        throw new Error(`no case named ${name}`);
    }

    return found;
}

const mediaOf = (name: string): Media =>
    caseNamed(name).input.media as unknown as Media;
const BOOK = mediaOf('a rate inside the range is applied');
const CHANNEL = mediaOf(
    'the feature is absent for a media that cannot change speed'
);

/**
 * A player as the framework runs it: the rate its media status carries, the
 * media loaded and the listeners the receiver added.
 */
class FakePlayer {
    rate = 1;
    media: object | null = null;
    // The rate of every SetPlaybackRate request the receiver sent itself, in
    // order.
    requests: (number | undefined)[] = [];
    private listeners = new Map<string, (() => void)[]>();
    private interceptor: ((request: RateRequest) => RateRequest) | undefined;

    addEventListener(types: string | string[], listener: () => void): void {
        for (const type of Array.isArray(types) ? types : [types]) {
            this.listeners.set(type, [
                ...(this.listeners.get(type) ?? []),
                listener
            ]);
        }
    }

    fire(type: string): void {
        for (const listener of this.listeners.get(type) ?? []) {
            listener();
        }
    }

    getMediaInformation(): object | null {
        return this.media;
    }

    getPlaybackRate(): number {
        return this.rate;
    }

    getPlayerState(): string {
        return 'PLAYING';
    }

    setMessageInterceptor(
        type: string,
        interceptor: (request: RateRequest) => RateRequest
    ): void {
        expect(type).toBe('SET_PLAYBACK_RATE');
        this.interceptor = interceptor;
    }

    stop(): void {
        this.media = null;
    }

    sendLocalMediaRequest(request: RateRequest): void {
        expect(request.type).toBe('SET_PLAYBACK_RATE');
        this.requests.push(request.playbackRate);
        this.handle(request);
    }

    /**
     * The standard media command of a sender, a voice command included.
     * @param request - its rate, given or relative
     */
    senderRequest(request: Omit<RateRequest, 'type'>): void {
        this.handle({ ...request, type: 'SET_PLAYBACK_RATE' });
    }

    // As the framework: every request goes through the interceptor, and a
    // rate outside its range is refused, the status keeping the one it had.
    private handle(given: RateRequest): void {
        const request = this.interceptor ? this.interceptor(given) : given;
        const rate =
            request.playbackRate ??
            (request.relativePlaybackRate ?? Number.NaN) * this.rate;

        if (rate >= FRAMEWORK_RANGE.min && rate <= FRAMEWORK_RANGE.max) {
            this.rate = rate;
        }
    }
}

let player: FakePlayer;

/**
 * The modules, fresh, the rate and the capabilities following a new player.
 * @returns the modules a case goes through
 */
async function load(): Promise<{
    CommandHandler: typeof import('../commandHandler').CommandHandler;
    PlaybackManager: typeof import('../playbackManager').PlaybackManager;
    PlaybackRate: typeof import('../playbackRate').PlaybackRate;
    canChangeRate: typeof import('../playbackRate').canChangeRate;
}> {
    const { Capabilities } = await import('../capabilities');
    const { CommandHandler } = await import('../commandHandler');
    const { PlaybackManager } = await import('../playbackManager');
    const { canChangeRate, PlaybackRate } = await import('../playbackRate');

    player = new FakePlayer();

    const playerManager = player as unknown as framework.PlayerManager;

    PlaybackManager.setPlayerManager(playerManager);
    CommandHandler.configure(playerManager);
    Capabilities.install(playerManager);
    PlaybackRate.install(playerManager);

    return { canChangeRate, CommandHandler, PlaybackManager, PlaybackRate };
}

/**
 * Puts a media on the TV, as a load leaves it.
 * @param PlaybackManager - the manager whose state says what plays
 * @param media - the media, nothing loaded when null
 */
function plays(
    PlaybackManager: typeof import('../playbackManager').PlaybackManager,
    media: Media | null
): void {
    Object.assign(PlaybackManager.playbackState, media ?? NOTHING_LOADED);
    player.media = media ? { contentId: 'stream' } : null;
}

const messageOf = (request: {
    command: string;
    options: object;
}): DataMessage =>
    ({ command: request.command, options: request.options }) as DataMessage;

/**
 * The playbackRate feature of the last capabilities answer.
 * @returns its details, null when the answer leaves it out
 */
function announcedFeature(): unknown {
    const answers = mocks.sent.filter((m) => m.type === 'capabilities');
    const last = answers[answers.length - 1];

    expect(last).toBeDefined();

    const data = last.data as { features: Record<string, unknown> };

    return data.features.playbackRate ?? null;
}

beforeEach(() => {
    vi.resetModules();
    mocks.sent.length = 0;
    mocks.server = Promise.resolve(true);
    // @ts-expect-error cast is defined globally by the framework, replaced here.
    global.cast = {
        framework: {
            events: { EventType: { PLAYER_LOAD_COMPLETE: LOAD_COMPLETE } },
            messages: {
                MessageType: { SET_PLAYBACK_RATE: 'SET_PLAYBACK_RATE' },
                PlayerState: { IDLE: 'IDLE' },
                SetPlaybackRateRequestData: class {
                    type = 'SET_PLAYBACK_RATE';
                    customData?: Record<string, unknown>;
                    playbackRate?: number;
                }
            }
        }
    };
    global.window = {
        castReceiverContext: {
            sendCustomMessage: (
                _namespace: string,
                _senderId: string | undefined,
                message: BusMessage
            ): void => {
                mocks.sent.push(message);
            }
        },
        senderId: 'sender-1'
    } as unknown as Window & typeof globalThis;
});

const RATE_CASES = vectors.cases.filter(
    (c) => c.input.request.command === 'SetPlaybackRate'
);
const FEATURE_CASES = vectors.cases.filter(
    (c) => c.input.request.command === 'GetCapabilities'
);

test('every case of the copy is replayed', () => {
    expect([...RATE_CASES, ...FEATURE_CASES].map((c) => c.name).sort()).toEqual(
        vectors.cases.map((c) => c.name).sort()
    );
});

describe('the copy', () => {
    test.each(RATE_CASES.map((c) => [c.name, c] as const))(
        '%s',
        async (_name, c) => {
            const { CommandHandler, PlaybackManager } = await load();

            plays(PlaybackManager, c.input.media as unknown as Media);
            CommandHandler.processMessage(
                messageOf(c.input.request),
                c.input.request.command
            );

            // The rate the media status carries.
            expect(player.getPlaybackRate()).toBe(
                (c.expected as { playbackRate: number }).playbackRate
            );
        }
    );

    test.each(FEATURE_CASES.map((c) => [c.name, c] as const))(
        '%s',
        async (_name, c) => {
            const { CommandHandler, PlaybackManager } = await load();

            plays(PlaybackManager, c.input.media as unknown as Media);
            CommandHandler.processMessage(
                messageOf(c.input.request),
                c.input.request.command
            );

            expect(announcedFeature()).toEqual(
                (c.expected as { feature: unknown }).feature
            );
        }
    );
});

// The one rule the measure on the TVs may change: this test changes with it.
describe('a media whose speed can change', () => {
    test('is any media but a live stream, played directly or transcoded', async () => {
        const { canChangeRate } = await load();

        expect(canChangeRate(BOOK)).toBe(true);
        expect(canChangeRate({ ...BOOK, playMethod: 'Transcode' })).toBe(true);
        expect(canChangeRate(NOTHING_LOADED)).toBe(true);
    });

    test('is not an infinite stream nor a TV channel', async () => {
        const { canChangeRate } = await load();

        expect(canChangeRate(CHANNEL)).toBe(false);
        expect(
            canChangeRate({
                ...BOOK,
                mediaSource: { IsInfiniteStream: true }
            })
        ).toBe(false);
        expect(
            canChangeRate({
                ...BOOK,
                item: { Id: 'channel', Type: 'TvChannel' }
            })
        ).toBe(false);
    });
});

describe('SetPlaybackRate', () => {
    const setRate = (
        CommandHandler: typeof import('../commandHandler').CommandHandler,
        options: object
    ): void =>
        CommandHandler.processMessage(
            messageOf({ command: 'SetPlaybackRate', options }),
            'SetPlaybackRate'
        );

    test('clamps a rate below the range to min', async () => {
        const { CommandHandler, PlaybackManager } = await load();

        plays(PlaybackManager, BOOK);
        setRate(CommandHandler, { rate: 0.25 });

        expect(player.getPlaybackRate()).toBe(0.5);
    });

    test.each([
        ['no rate', {}],
        ['a rate of 0', { rate: 0 }],
        ['a negative rate', { rate: -1 }],
        ['a rate that is no number', { rate: Number.NaN }],
        ['a rate as text', { rate: '1.5' }]
    ])('changes nothing with %s', async (_name, options) => {
        const { CommandHandler, PlaybackManager, PlaybackRate } = await load();

        plays(PlaybackManager, BOOK);
        setRate(CommandHandler, { rate: 1.25 });
        setRate(CommandHandler, options);

        expect(player.requests).toEqual([1.25]);
        expect(PlaybackRate.forLoad(BOOK)).toBe(1.25);
    });

    test('with nothing loaded waits for the next load', async () => {
        const { CommandHandler, PlaybackManager, PlaybackRate } = await load();

        plays(PlaybackManager, null);
        setRate(CommandHandler, { rate: 1.5 });

        expect(player.requests).toEqual([]);
        expect(PlaybackRate.forLoad(BOOK)).toBe(1.5);
    });

    test('leaves a live stream at 1', async () => {
        const { CommandHandler, PlaybackManager, PlaybackRate } = await load();

        plays(PlaybackManager, CHANNEL);
        setRate(CommandHandler, { rate: 1.5 });

        expect(player.getPlaybackRate()).toBe(1);
        expect(PlaybackRate.forLoad(CHANNEL)).toBe(1);
    });
});

describe('the rate held', () => {
    test('goes over the next items of the queue, an append included', async () => {
        const { CommandHandler, PlaybackManager, PlaybackRate } = await load();

        plays(PlaybackManager, BOOK);
        CommandHandler.processMessage(
            messageOf({ command: 'SetPlaybackRate', options: { rate: 1.5 } }),
            'SetPlaybackRate'
        );
        CommandHandler.processMessage(
            messageOf({ command: 'PlayNext', options: { items: [] } }),
            'PlayNext'
        );
        CommandHandler.processMessage(
            messageOf({ command: 'PlayLast', options: { items: [] } }),
            'PlayLast'
        );

        expect(PlaybackRate.forLoad(BOOK)).toBe(1.5);
    });

    describe.each(['PlayNow', 'Shuffle', 'InstantMix'])(
        'with %s, which starts a new queue',
        (command) => {
            const startQueue = (
                CommandHandler: typeof import('../commandHandler').CommandHandler
            ): void =>
                CommandHandler.processMessage(
                    messageOf({
                        command,
                        options: { items: [{ Id: 'next' }] }
                    }),
                    command
                );

            test('goes back to 1 once the queue starts', async () => {
                const { CommandHandler, PlaybackManager, PlaybackRate } =
                    await load();
                let answer: (gives: boolean) => void = () => undefined;

                mocks.server = new Promise((resolve) => (answer = resolve));
                plays(PlaybackManager, BOOK);
                CommandHandler.processMessage(
                    messageOf({
                        command: 'SetPlaybackRate',
                        options: { rate: 1.5 }
                    }),
                    'SetPlaybackRate'
                );
                startQueue(CommandHandler);

                // The queue that plays keeps its rate until the server
                // gives the items.
                expect(PlaybackRate.forLoad(BOOK)).toBe(1.5);

                answer(true);
                await vi.waitFor(() =>
                    expect(PlaybackRate.forLoad(BOOK)).toBe(1)
                );
            });

            test('takes the rate a sender sets after it, before the server answers', async () => {
                const { CommandHandler, PlaybackManager, PlaybackRate } =
                    await load();
                let answer: (gives: boolean) => void = () => undefined;

                mocks.server = new Promise((resolve) => (answer = resolve));
                plays(PlaybackManager, BOOK);
                startQueue(CommandHandler);
                CommandHandler.processMessage(
                    messageOf({
                        command: 'SetPlaybackRate',
                        options: { rate: 2 }
                    }),
                    'SetPlaybackRate'
                );
                answer(true);
                // The new queue goes out to the senders once it is in place.
                await vi.waitFor(() =>
                    expect(mocks.sent.map((m) => m.type)).toContain('queue')
                );

                expect(PlaybackRate.forLoad(BOOK)).toBe(2);
            });

            test('that the server does not give leaves the rate of the queue that plays', async () => {
                const { CommandHandler, PlaybackManager, PlaybackRate } =
                    await load();

                mocks.server = Promise.resolve(false);
                plays(PlaybackManager, BOOK);
                CommandHandler.processMessage(
                    messageOf({
                        command: 'SetPlaybackRate',
                        options: { rate: 1.5 }
                    }),
                    'SetPlaybackRate'
                );
                startQueue(CommandHandler);
                await mocks.server;
                await Promise.resolve();

                expect(PlaybackRate.forLoad(BOOK)).toBe(1.5);
            });
        }
    );

    test('is put back when a load completes at another rate', async () => {
        const { CommandHandler, PlaybackManager } = await load();

        plays(PlaybackManager, BOOK);
        CommandHandler.processMessage(
            messageOf({ command: 'SetPlaybackRate', options: { rate: 1.5 } }),
            'SetPlaybackRate'
        );
        // A load that did not take the rate: the request came while it ran.
        player.rate = 1;
        player.requests.length = 0;
        player.fire(LOAD_COMPLETE);

        expect(player.requests).toEqual([1.5]);
        expect(player.getPlaybackRate()).toBe(1.5);

        // A load at the rate held asks nothing.
        player.requests.length = 0;
        player.fire(LOAD_COMPLETE);

        expect(player.requests).toEqual([]);
    });
});

describe('a standard SET_PLAYBACK_RATE from a sender', () => {
    test('is held as SetPlaybackRate is, for the next items', async () => {
        const { PlaybackManager, PlaybackRate } = await load();

        plays(PlaybackManager, BOOK);
        player.senderRequest({ playbackRate: 1.5 });

        expect(player.getPlaybackRate()).toBe(1.5);
        expect(PlaybackRate.forLoad(BOOK)).toBe(1.5);

        player.senderRequest({ relativePlaybackRate: 2 });

        // Clamped as SetPlaybackRate is: 3 would be refused.
        expect(player.getPlaybackRate()).toBe(2);
        expect(PlaybackRate.forLoad(BOOK)).toBe(2);
    });

    test('leaves a live stream at 1', async () => {
        const { PlaybackManager } = await load();

        plays(PlaybackManager, CHANNEL);
        player.senderRequest({ playbackRate: 1.5 });

        expect(player.getPlaybackRate()).toBe(1);
    });

    test('is not what the receiver asks itself: the rate held over a live stream comes back after it', async () => {
        const { CommandHandler, PlaybackManager, PlaybackRate } = await load();

        plays(PlaybackManager, CHANNEL);
        CommandHandler.processMessage(
            messageOf({ command: 'SetPlaybackRate', options: { rate: 1.5 } }),
            'SetPlaybackRate'
        );
        player.fire(LOAD_COMPLETE);

        expect(player.getPlaybackRate()).toBe(1);
        expect(PlaybackRate.forLoad(BOOK)).toBe(1.5);
    });
});

describe('the feature', () => {
    test('is announced while nothing is loaded', async () => {
        const { CommandHandler, PlaybackManager } = await load();

        plays(PlaybackManager, null);
        CommandHandler.processMessage(
            messageOf({ command: 'GetCapabilities', options: {} }),
            'GetCapabilities'
        );

        expect(announcedFeature()).toEqual(FRAMEWORK_RANGE);
    });

    test('goes out of the answer, sent again, after the load of a live stream, and back after the next', async () => {
        const { CommandHandler, PlaybackManager } = await load();

        plays(PlaybackManager, BOOK);
        CommandHandler.processMessage(
            messageOf({ command: 'GetCapabilities', options: {} }),
            'GetCapabilities'
        );
        mocks.sent.length = 0;
        plays(PlaybackManager, CHANNEL);
        player.fire(LOAD_COMPLETE);

        expect(announcedFeature()).toBeNull();

        mocks.sent.length = 0;
        plays(PlaybackManager, BOOK);
        player.fire(LOAD_COMPLETE);

        expect(announcedFeature()).toEqual(FRAMEWORK_RANGE);
    });
});
