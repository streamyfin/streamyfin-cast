import type {
    BaseItemDto,
    MediaSourceInfo,
    MediaStream,
    UserConfiguration
} from '@jellyfin/sdk/lib/generated-client';
import type { PlaybackState } from './playbackManager';
import type { PlayRequest } from '~/types/global';

// What an item the queue moves to keeps from the item before it.
export type PreviousItem = Pick<
    PlaybackState,
    'audioStreamIndex' | 'itemId' | 'mediaSource' | 'subtitleStreamIndex'
>;

type StreamType = 'Audio' | 'Subtitle';

// A stream must score this much to stand for the one picked before.
const MATCH_THRESHOLD = 3;

// ISO 639-2 gives these languages two codes and files use either: each
// terminology code with its bibliographic one.
const BIBLIOGRAPHIC_CODES = new Map([
    ['bod', 'tib'],
    ['ces', 'cze'],
    ['cym', 'wel'],
    ['deu', 'ger'],
    ['ell', 'gre'],
    ['eus', 'baq'],
    ['fas', 'per'],
    ['fra', 'fre'],
    ['hye', 'arm'],
    ['isl', 'ice'],
    ['kat', 'geo'],
    ['mkd', 'mac'],
    ['mri', 'mao'],
    ['msa', 'may'],
    ['mya', 'bur'],
    ['nld', 'dut'],
    ['ron', 'rum'],
    ['slk', 'slo'],
    ['sqi', 'alb'],
    ['zho', 'chi']
]);

/**
 * Get the language of a stream, written one way.
 * @param stream - the stream
 * @returns its code in lower case, the bibliographic one of two, or undefined
 * when it has none or an undetermined one
 */
function getLanguage(stream: MediaStream): string | undefined {
    const language = stream.Language?.toLowerCase();

    if (!language || language === 'und') {
        return undefined;
    }

    return BIBLIOGRAPHIC_CODES.get(language) ?? language;
}

/**
 * Whether a stream says its language.
 * @param stream - the stream
 * @returns true when it has one, other than undetermined
 */
function hasLanguage(stream: MediaStream): boolean {
    return getLanguage(stream) !== undefined;
}

/**
 * Whether two streams are in the same language.
 * @param picked - stream picked on the item before
 * @param stream - stream of the next item
 * @returns whether they are, or undefined when it cannot be told: either has
 * no language, or one writes it in two letters and the other in three
 */
function isSameLanguage(
    picked: MediaStream,
    stream: MediaStream
): boolean | undefined {
    const pickedLanguage = getLanguage(picked);
    const language = getLanguage(stream);

    if (!pickedLanguage || !language) {
        return undefined;
    }

    return pickedLanguage.length === language.length
        ? pickedLanguage === language
        : undefined;
}

/**
 * Score how well a stream of the next item stands for the one picked before:
 * 1 for the same codec, 1 for the same place, 2 for the same title and 3 for
 * the same language. Subtitles of the same kind add 2, and 1 more when both or
 * neither are for the hearing impaired, once they share something else.
 * @param type - type of the streams
 * @param picked - stream picked on the item before
 * @param stream - stream of the next item
 * @param samePlace - whether it comes at the same place among its type
 * @returns the score, 0 for two languages, for a subtitle with a language
 * against one without, or forced against full
 */
function scoreStream(
    type: StreamType,
    picked: MediaStream,
    stream: MediaStream,
    samePlace: boolean
): number {
    const sameLanguage = isSameLanguage(picked, stream);

    // A stream in one language never stands for one in another. A subtitle
    // with a language never stands for one without, nor forced subtitles for
    // full ones, nor the reverse, whatever else they share.
    if (
        sameLanguage === false ||
        (type === 'Subtitle' &&
            (hasLanguage(picked) !== hasLanguage(stream) ||
                !!picked.IsForced !== !!stream.IsForced))
    ) {
        return 0;
    }

    let score = 0;

    if (picked.Codec && picked.Codec === stream.Codec) {
        score += 1;
    }

    if (samePlace) {
        score += 1;
    }

    if (picked.DisplayTitle && picked.DisplayTitle === stream.DisplayTitle) {
        score += 2;
    }

    // The language alone clears the threshold: the next file often lists and
    // names the same language differently.
    if (sameLanguage) {
        score += 3;
    }

    // Subtitles also keep their kind within one language, or with no language
    // on either side: forced or full, as checked above, and for the hearing
    // impaired or not. The kind only ranks streams that share something else:
    // it never makes a match alone.
    if (
        type === 'Subtitle' &&
        score > 0 &&
        (sameLanguage || (!hasLanguage(picked) && !hasLanguage(stream)))
    ) {
        score += 2;

        if (!!picked.IsHearingImpaired === !!stream.IsHearingImpaired) {
            score += 1;
        }
    }

    return score;
}

/**
 * Find the stream of the next item that stands for the one picked before.
 * Stream indexes differ from a file to the next: only what a stream is counts.
 * @param type - type of the stream
 * @param pickedIndex - index of the stream picked before, -1 for none
 * @param pickedSource - media source it was picked in
 * @param source - media source of the next item
 * @returns its index, -1 for subtitles turned off, or undefined to leave the pick to the server
 */
function matchStream(
    type: StreamType,
    pickedIndex: number | null,
    pickedSource: MediaSourceInfo | null,
    source: MediaSourceInfo | undefined
): number | undefined {
    if (pickedIndex === -1) {
        return type === 'Subtitle' ? -1 : undefined;
    }

    const pickedStreams =
        pickedSource?.MediaStreams?.filter((s) => s.Type === type) ?? [];
    const pickedPlace = pickedStreams.findIndex((s) => s.Index === pickedIndex);

    if (pickedPlace < 0) {
        return undefined;
    }

    let bestIndex: number | undefined;
    let bestScore = MATCH_THRESHOLD - 1;

    source?.MediaStreams?.filter((s) => s.Type === type).forEach(
        (stream, place) => {
            const score = scoreStream(
                type,
                pickedStreams[pickedPlace],
                stream,
                place === pickedPlace
            );

            if (score > bestScore && stream.Index != null) {
                bestScore = score;
                bestIndex = stream.Index;
            }
        }
    );

    return bestIndex;
}

/**
 * Get how to play the item a queue moves to, after the item before it: from
 * its resume point, with the audio and subtitles matching the ones picked on
 * the item before when the user keeps them, as Streamyfin's player on the
 * phone does.
 * @param item - the item, as the server returns it
 * @param previous - state of the item before it
 * @param configuration - the user's settings, when they could be read
 * @returns options to add to the play request
 */
export function getQueueItemOptions(
    item: BaseItemDto,
    previous: PreviousItem,
    configuration?: UserConfiguration | null
): Pick<
    PlayRequest,
    | 'audioStreamIndex'
    | 'mediaSourceId'
    | 'startPositionTicks'
    | 'subtitleStreamIndex'
> {
    const options: ReturnType<typeof getQueueItemOptions> = {};
    // Stream indexes belong to a version. Of several, the receiver picks the
    // one to play once the server answers: no index can be chosen before.
    const source =
        item.MediaSources?.length === 1 ? item.MediaSources[0] : undefined;
    const audioStreamIndex = configuration?.RememberAudioSelections
        ? matchStream(
              'Audio',
              previous.audioStreamIndex,
              previous.mediaSource,
              source
          )
        : undefined;
    const subtitleStreamIndex = configuration?.RememberSubtitleSelections
        ? matchStream(
              'Subtitle',
              previous.subtitleStreamIndex,
              previous.mediaSource,
              source
          )
        : undefined;
    const positionTicks = item.UserData?.PlaybackPositionTicks ?? 0;

    // On a repeat the item that ended plays again: its resume point is the
    // one its stop is about to clear.
    if (positionTicks > 0 && item.Id !== previous.itemId) {
        options.startPositionTicks = positionTicks;
    }

    if (audioStreamIndex !== undefined) {
        options.audioStreamIndex = audioStreamIndex;
    }

    if (subtitleStreamIndex !== undefined) {
        options.subtitleStreamIndex = subtitleStreamIndex;
    }

    // The server applies stream indexes only along with the version they
    // belong to: without it, it plays the tracks it would pick itself.
    if (
        source?.Id &&
        (audioStreamIndex !== undefined || subtitleStreamIndex !== undefined)
    ) {
        options.mediaSourceId = source.Id;
    }

    return options;
}
