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

/**
 * Whether a stream says its language.
 * @param stream - the stream
 * @returns true when it has one, other than undetermined
 */
function hasLanguage(stream: MediaStream): boolean {
    return !!stream.Language && stream.Language !== 'und';
}

/**
 * Score how well a stream of the next item stands for the one picked before,
 * as Streamyfin's player on the phone and Jellyfin Web score it.
 * @param type - type of the streams
 * @param picked - stream picked on the item before
 * @param stream - stream of the next item
 * @param samePlace - whether it comes at the same place among its type
 * @returns the score, 0 for a subtitle with a language against one without,
 * or forced against full
 */
function scoreStream(
    type: StreamType,
    picked: MediaStream,
    stream: MediaStream,
    samePlace: boolean
): number {
    const sameLanguage =
        hasLanguage(picked) && picked.Language === stream.Language;

    // A subtitle with a language never stands for one without, nor forced
    // subtitles for full ones, nor the reverse, whatever else they share.
    if (
        type === 'Subtitle' &&
        (hasLanguage(picked) !== hasLanguage(stream) ||
            !!picked.IsForced !== !!stream.IsForced)
    ) {
        return 0;
    }

    let score = 0;

    if (picked.Codec === stream.Codec) {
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
