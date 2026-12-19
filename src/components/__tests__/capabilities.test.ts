import { beforeEach, describe, expect, test, vi } from 'vitest';
import { version as packageVersion } from '../../../package.json';
import vectors from '../../__tests__/fixtures/capabilities.json';
import type { BusMessage, DataMessage, Features } from '../../types/global';

const NAMESPACE = 'urn:x-cast:com.connectsdk';
const LOAD_COMPLETE = 'PLAYER_LOAD_COMPLETE';

const mocks = vi.hoisted(() => ({
    broadcastToMessageBus: vi.fn(),
    sendCustomMessage: vi.fn()
}));

// vi.mock is hoisted above the imports. The real modules start the receiver
// on import, which needs a DOM and the cast framework; the handler only needs
// what they export.
vi.mock('../../helpers', () => ({
    broadcastToMessageBus: mocks.broadcastToMessageBus,
    getReportingParams: (): object => ({}),
    TicksPerSecond: 10000000
}));
vi.mock('../maincontroller', () => ({
    instantMix: vi.fn(),
    seek: vi.fn(),
    setAudioStreamIndex: vi.fn(),
    setSubtitleStreamIndex: vi.fn(),
    shuffle: vi.fn(),
    translateItems: vi.fn()
}));
vi.mock('../jellyfinActions', () => ({ reportPlaybackProgress: vi.fn() }));
// Nothing loaded, so the playback rate is announced.
vi.mock('../playbackManager', () => ({
    PlaybackManager: {
        playbackState: { item: null, mediaSource: null, playMethod: undefined }
    }
}));
vi.mock('../documentManager', () => ({ DocumentManager: {} }));

interface Answer {
    data: { features: Features; protocol: number; version: string };
    type: 'capabilities';
}

// The answers this receiver sends, and the one a receiver without the
// command sends. The other cases are about what a sender reads: keys of a
// newer receiver it does not know, and its wait for an answer.
const ANSWERS = ['an answer with features', 'an answer with no feature'];
const OLDER_RECEIVER = 'a receiver that answers Unknown command has no feature';
const SENDER_ONLY = [
    'unknown feature keys are kept out',
    'no answer within RECEIVER_STATUS_TIMEOUT_MS has no feature'
];

/**
 * A case of the copy, by name.
 * @param name - name of the case
 * @returns the case
 */
function caseNamed(name: string): (typeof vectors.cases)[number] {
    const found = vectors.cases.find((c) => c.name === name);

    if (!found) {
        throw new Error(`no case named ${name}`);
    }

    return found;
}

/**
 * The answer a case pins, under the version this receiver reports to the
 * server: the copy stands for it with a version of its own.
 * @param name - name of the case
 * @returns the answer, as this receiver sends it
 */
function answerOf(name: string): Answer {
    const answer = caseNamed(name).input as unknown as Answer;

    return { ...answer, data: { ...answer.data, version: packageVersion } };
}

const message = (command: string, options = {}): DataMessage =>
    ({ command, options }) as DataMessage;

let loadComplete: (() => void) | undefined;

/**
 * The modules, fresh: what was announced last is the module's own.
 * @returns the command handler and the capabilities, the listener of a load
 * added
 */
async function load(): Promise<{
    Capabilities: typeof import('../capabilities').Capabilities;
    CommandHandler: typeof import('../commandHandler').CommandHandler;
}> {
    const { Capabilities } = await import('../capabilities');
    const { CommandHandler } = await import('../commandHandler');

    Capabilities.install({
        addEventListener: (type: string, listener: () => void): void => {
            if (type === LOAD_COMPLETE) {
                loadComplete = listener;
            }
        }
    } as unknown as framework.PlayerManager);

    return { Capabilities, CommandHandler };
}

/**
 * What the receiver sent on its channel with sendCustomMessage.
 * @returns each message with the sender it went to
 */
function sent(): { message: BusMessage; senderId: string | undefined }[] {
    return mocks.sendCustomMessage.mock.calls.map(
        ([namespace, senderId, sentMessage]) => {
            expect(namespace).toBe(NAMESPACE);

            return { message: sentMessage as BusMessage, senderId };
        }
    );
}

beforeEach(() => {
    vi.resetModules();
    vi.restoreAllMocks();
    mocks.broadcastToMessageBus.mockClear();
    mocks.sendCustomMessage.mockClear();
    loadComplete = undefined;
    // @ts-expect-error cast is defined globally by the framework, replaced here.
    global.cast = {
        framework: {
            events: { EventType: { PLAYER_LOAD_COMPLETE: LOAD_COMPLETE } }
        }
    };
    global.window = {
        castReceiverContext: { sendCustomMessage: mocks.sendCustomMessage },
        // The sender that asked.
        senderId: 'sender-1'
    } as unknown as Window & typeof globalThis;
});

test('every case of the copy is replayed or skipped by name', () => {
    expect(vectors.cases.map((c) => c.name).sort()).toEqual(
        [...ANSWERS, OLDER_RECEIVER, ...SENDER_ONLY].sort()
    );
});

describe('GetCapabilities', () => {
    test.each(ANSWERS)(
        'answers on the bus with the version and the features: %s',
        async (name) => {
            const { Capabilities, CommandHandler } = await load();
            const answer = answerOf(name);

            vi.spyOn(Capabilities, 'getFeatures').mockReturnValue(
                answer.data.features
            );
            CommandHandler.processMessage(
                message(vectors.request.command, vectors.request.options),
                vectors.request.command
            );

            expect(sent().map((s) => s.message)).toEqual([answer]);
        }
    );

    test('is answered with the queue edits, the sleep timer, m4b and the playback rate by this receiver', async () => {
        const { CommandHandler } = await load();
        const answer = answerOf('an answer with no feature');

        CommandHandler.processMessage(
            message(vectors.request.command),
            vectors.request.command
        );

        expect(sent().map((s) => s.message)).toEqual([
            {
                ...answer,
                data: {
                    ...answer.data,
                    features: {
                        m4b: {},
                        playbackRate: { max: 2, min: 0.5 },
                        queueEdit: {},
                        sleepTimer: {}
                    }
                }
            }
        ]);
    });

    test('the answer goes to every sender', async () => {
        const { CommandHandler } = await load();

        CommandHandler.processMessage(
            message(vectors.request.command),
            vectors.request.command
        );

        // No sender id is a broadcast, to the senders that did not ask too.
        expect(sent().map((s) => s.senderId)).toEqual([undefined]);
    });

    test('a receiver without it answers with the Unknown command error the senders read as no feature', async () => {
        const { CommandHandler } = await load();

        // What any command it does not know gets: a receiver from before
        // GetCapabilities answers it so.
        CommandHandler.defaultHandler(message(vectors.request.command));

        expect(mocks.broadcastToMessageBus).toHaveBeenCalledWith(
            caseNamed(OLDER_RECEIVER).input
        );
    });
});

describe('a load', () => {
    test('that changes the features sends them again', async () => {
        const { Capabilities, CommandHandler } = await load();

        CommandHandler.processMessage(
            message(vectors.request.command),
            vectors.request.command
        );
        mocks.sendCustomMessage.mockClear();
        // A feature that depends on the media loaded, gone with this one.
        vi.spyOn(Capabilities, 'getFeatures').mockReturnValue(
            answerOf('an answer with no feature').data.features
        );
        loadComplete?.();

        expect(sent()).toEqual([
            {
                message: answerOf('an answer with no feature'),
                senderId: undefined
            }
        ]);
    });

    test('that leaves the features as they were sends nothing', async () => {
        const { CommandHandler } = await load();

        CommandHandler.processMessage(
            message(vectors.request.command),
            vectors.request.command
        );
        mocks.sendCustomMessage.mockClear();
        loadComplete?.();

        expect(sent()).toEqual([]);
    });

    test('sends nothing while no sender has asked', async () => {
        const { Capabilities } = await load();

        vi.spyOn(Capabilities, 'getFeatures').mockReturnValue(
            answerOf('an answer with features').data.features
        );
        loadComplete?.();

        expect(sent()).toEqual([]);
    });
});
