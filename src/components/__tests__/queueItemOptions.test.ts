import type {
    BaseItemDto,
    MediaStream,
    UserConfiguration
} from '@jellyfin/sdk/lib/generated-client';
import { describe, expect, test } from 'vitest';
import { getQueueItemOptions, type PreviousItem } from '../queueItemOptions';

const french: MediaStream = {
    Codec: 'aac',
    DisplayTitle: 'French - AAC - Stereo',
    Language: 'fre',
    Type: 'Audio'
};
const english: MediaStream = {
    Codec: 'aac',
    DisplayTitle: 'English - AAC - Stereo',
    Language: 'eng',
    Type: 'Audio'
};
// Shares codec and title with the French audio, but not its language.
const englishFrenchTitle: MediaStream = {
    ...english,
    DisplayTitle: french.DisplayTitle
};
const fullSubtitles: MediaStream = {
    Codec: 'subrip',
    DisplayTitle: 'English - SUBRIP',
    Language: 'eng',
    Type: 'Subtitle'
};
const forcedSubtitles: MediaStream = {
    ...fullSubtitles,
    DisplayTitle: 'English (Forced) - SUBRIP',
    IsForced: true
};
// An external file named without its language.
const unlabeledSubtitles: MediaStream = { Codec: 'subrip', Type: 'Subtitle' };
// Shares codec and title with the English subtitles, but not their language.
const unlabeledEnglishTitle: MediaStream = {
    ...unlabeledSubtitles,
    DisplayTitle: fullSubtitles.DisplayTitle
};
const spanishSubtitles: MediaStream = {
    Codec: 'subrip',
    Language: 'spa',
    Type: 'Subtitle'
};

/**
 * Number streams as a file lists them, after its video.
 * @param streams - streams in the order of the file
 * @returns the streams with their indexes
 */
function indexed(streams: MediaStream[]): MediaStream[] {
    const all: MediaStream[] = [{ Type: 'Video' }, ...streams];

    return all.map((stream, index) => ({ ...stream, Index: index }));
}

// French audio and full English subtitles picked on the item before.
const previous: PreviousItem = {
    audioStreamIndex: 2,
    itemId: 'previous',
    mediaSource: {
        MediaStreams: indexed([english, french, fullSubtitles, forcedSubtitles])
    },
    subtitleStreamIndex: 3
};
const unlabeled: PreviousItem = {
    audioStreamIndex: 1,
    itemId: 'previous',
    mediaSource: { MediaStreams: indexed([french, unlabeledSubtitles]) },
    subtitleStreamIndex: 2
};
// English audio picked, its language written in two letters.
const twoLetters: PreviousItem = {
    audioStreamIndex: 1,
    itemId: 'previous',
    mediaSource: { MediaStreams: indexed([{ ...english, Language: 'en' }]) },
    subtitleStreamIndex: null
};
const keepBoth: UserConfiguration = {
    RememberAudioSelections: true,
    RememberSubtitleSelections: true
};

/**
 * The item a queue moves to.
 * @param streams - its streams, in the order of its file
 * @param item - what differs from an item resumed at 83.8 s
 * @returns the item
 */
function nextItem(streams: MediaStream[], item: BaseItemDto = {}): BaseItemDto {
    return {
        Id: 'next',
        MediaSources: [{ Id: 'nextSource', MediaStreams: indexed(streams) }],
        UserData: { PlaybackPositionTicks: 838000000 },
        ...item
    };
}

describe('the item a queue moves to', () => {
    test.each([
        [
            'keeps the picked languages under their own indexes',
            previous,
            keepBoth,
            nextItem([french, english, forcedSubtitles, fullSubtitles]),
            {
                audioStreamIndex: 1,
                mediaSourceId: 'nextSource',
                startPositionTicks: 838000000,
                subtitleStreamIndex: 4
            }
        ],
        [
            'keeps forced subtitles forced',
            { ...previous, subtitleStreamIndex: 4 },
            keepBoth,
            nextItem([french, english, fullSubtitles, forcedSubtitles]),
            {
                audioStreamIndex: 1,
                mediaSourceId: 'nextSource',
                startPositionTicks: 838000000,
                subtitleStreamIndex: 4
            }
        ],
        // Codec, place and title alone clear the threshold.
        [
            'never matches audio to another language, even by title',
            previous,
            keepBoth,
            nextItem([english, englishFrenchTitle]),
            { startPositionTicks: 838000000 }
        ],
        [
            'never matches subtitles to another language, even by title',
            previous,
            keepBoth,
            nextItem([french, english, { ...fullSubtitles, Language: 'spa' }]),
            {
                audioStreamIndex: 1,
                mediaSourceId: 'nextSource',
                startPositionTicks: 838000000
            }
        ],
        // The same language, under its other ISO 639-2 code, with nothing else
        // in common.
        [
            'keeps audio whose language the next file writes another way',
            previous,
            keepBoth,
            nextItem([
                {
                    ...french,
                    Codec: 'ac3',
                    DisplayTitle: 'Français',
                    Language: 'fra'
                },
                english
            ]),
            {
                audioStreamIndex: 1,
                mediaSourceId: 'nextSource',
                startPositionTicks: 838000000
            }
        ],
        [
            'never matches audio to another language written another way',
            twoLetters,
            keepBoth,
            nextItem([{ ...french, DisplayTitle: english.DisplayTitle }]),
            { startPositionTicks: 838000000 }
        ],
        [
            'keeps audio whose language the next file writes in three letters',
            twoLetters,
            keepBoth,
            nextItem([
                french,
                {
                    ...english,
                    Codec: 'ac3',
                    DisplayTitle: 'English 5.1',
                    Language: 'ENG'
                }
            ]),
            {
                audioStreamIndex: 2,
                mediaSourceId: 'nextSource',
                startPositionTicks: 838000000
            }
        ],
        [
            'never matches full subtitles to forced ones',
            previous,
            keepBoth,
            nextItem([french, english, forcedSubtitles]),
            {
                audioStreamIndex: 1,
                mediaSourceId: 'nextSource',
                startPositionTicks: 838000000
            }
        ],
        [
            'never matches forced subtitles to full ones',
            { ...previous, subtitleStreamIndex: 4 },
            keepBoth,
            nextItem([french, english, fullSubtitles]),
            {
                audioStreamIndex: 1,
                mediaSourceId: 'nextSource',
                startPositionTicks: 838000000
            }
        ],
        [
            'keeps subtitles turned off',
            { ...previous, subtitleStreamIndex: -1 },
            { RememberSubtitleSelections: true },
            nextItem([english, french, fullSubtitles]),
            {
                mediaSourceId: 'nextSource',
                startPositionTicks: 838000000,
                subtitleStreamIndex: -1
            }
        ],
        [
            'leaves a track with no match to the server',
            previous,
            keepBoth,
            nextItem([
                { ...english, DisplayTitle: 'German', Language: 'ger' },
                { ...fullSubtitles, DisplayTitle: 'German', Language: 'ger' }
            ]),
            { startPositionTicks: 838000000 }
        ],
        [
            'matches subtitles with no language to subtitles with none',
            unlabeled,
            keepBoth,
            nextItem([french, spanishSubtitles, unlabeledSubtitles]),
            {
                audioStreamIndex: 1,
                mediaSourceId: 'nextSource',
                startPositionTicks: 838000000,
                subtitleStreamIndex: 3
            }
        ],
        // Both full and not for the hearing impaired, with no codec, place or
        // title in common.
        [
            'never matches subtitles with no language on their kind alone',
            unlabeled,
            keepBoth,
            nextItem([
                french,
                spanishSubtitles,
                { ...unlabeledSubtitles, Codec: 'ass' }
            ]),
            {
                audioStreamIndex: 1,
                mediaSourceId: 'nextSource',
                startPositionTicks: 838000000
            }
        ],
        [
            'never counts a missing codec as a shared one',
            {
                ...unlabeled,
                mediaSource: {
                    MediaStreams: indexed([french, { Type: 'Subtitle' }])
                }
            },
            keepBoth,
            nextItem([french, spanishSubtitles, { Type: 'Subtitle' }]),
            {
                audioStreamIndex: 1,
                mediaSourceId: 'nextSource',
                startPositionTicks: 838000000
            }
        ],
        [
            'never matches subtitles with no language to another language',
            unlabeled,
            keepBoth,
            nextItem([french, spanishSubtitles]),
            {
                audioStreamIndex: 1,
                mediaSourceId: 'nextSource',
                startPositionTicks: 838000000
            }
        ],
        // Codec, place and title alone clear the threshold.
        [
            'never matches subtitles with no language to a language, even by title',
            {
                ...unlabeled,
                mediaSource: {
                    MediaStreams: indexed([french, unlabeledEnglishTitle])
                }
            },
            keepBoth,
            nextItem([french, fullSubtitles]),
            {
                audioStreamIndex: 1,
                mediaSourceId: 'nextSource',
                startPositionTicks: 838000000
            }
        ],
        [
            'never matches subtitles in a language to subtitles with none, even by title',
            previous,
            keepBoth,
            nextItem([french, english, unlabeledEnglishTitle]),
            {
                audioStreamIndex: 1,
                mediaSourceId: 'nextSource',
                startPositionTicks: 838000000
            }
        ],
        [
            'keeps subtitles whose language the next file writes another way',
            previous,
            keepBoth,
            nextItem([french, english, { ...fullSubtitles, Language: 'en' }]),
            {
                audioStreamIndex: 1,
                mediaSourceId: 'nextSource',
                startPositionTicks: 838000000,
                subtitleStreamIndex: 3
            }
        ],
        [
            'leaves the tracks to the server for an item with several versions',
            previous,
            keepBoth,
            {
                ...nextItem([french, english, forcedSubtitles, fullSubtitles]),
                MediaSources: [
                    { Id: 'first', MediaStreams: indexed([english, french]) },
                    { Id: 'second', MediaStreams: indexed([french, english]) }
                ]
            },
            { startPositionTicks: 838000000 }
        ],
        [
            'leaves the tracks to the server when the user does not keep them',
            previous,
            {
                RememberAudioSelections: false,
                RememberSubtitleSelections: false
            },
            nextItem([french, english, forcedSubtitles, fullSubtitles]),
            { startPositionTicks: 838000000 }
        ],
        [
            'starts from the beginning when it was never played',
            previous,
            undefined,
            nextItem([french], { UserData: {} }),
            {}
        ],
        // A repeat: its resume point is the one its stop is about to clear.
        [
            'starts from the beginning when it is the item that ended',
            previous,
            undefined,
            nextItem([french], { Id: 'previous' }),
            {}
        ]
    ])('%s', (_case, previousItem, configuration, item, options) => {
        expect(getQueueItemOptions(item, previousItem, configuration)).toEqual(
            options
        );
    });
});
