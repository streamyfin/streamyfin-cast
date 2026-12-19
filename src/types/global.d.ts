import {
    CastReceiverContext,
    PlayerManager
} from 'chromecast-caf-receiver/cast.framework';
import { SystemVolumeData } from 'chromecast-caf-receiver/cast.framework.system';
import type {
    BaseItemDto,
    MediaSourceInfo,
    PlayMethod,
    RepeatMode
} from '@jellyfin/sdk/lib/generated-client';
import type {
    HlsSegmentFormat,
    HlsVideoSegmentFormat,
    TextTrackEdgeType,
    Track
} from 'chromecast-caf-receiver/cast.framework.messages';

type BusMessageType =
    | 'capabilities'
    | 'connectionerror'
    | 'error'
    | 'playbackerror'
    | 'playbackprogress'
    | 'playbackstart'
    | 'playbackstop'
    | 'playstatechange'
    | 'queue'
    | 'queueRejected'
    | 'repeatmodechange'
    | 'sleepTimer'
    | 'volumechange';

// What the receiver can do beyond the commands every receiver takes: one key
// per function, an object of its details as the value, empty when it has none.
export type Features = Record<string, Record<string, unknown>>;

// The answer to GetCapabilities
export interface CapabilitiesData {
    features: Features;
    protocol: number;
    // The version the receiver reports to the server
    version: string;
}

// The queue as the senders see it, sent after every change and to GetQueue
export interface QueueData {
    // The item playing, -1 for none
    index: number;
    items: { id: string }[];
    // Counts changes of the items, not of the index
    version: number;
}

// An edit the receiver did not apply: the queue follows it
export interface QueueRejectedData {
    reason: 'range' | 'stale';
    // The version the receiver holds
    version: number;
}

// SetSleepTimer, in one of four forms: it replaces the timer that runs
export type SleepTimerRequest =
    | { mode: 'duration'; seconds: number }
    | { mode: 'endOfItem' }
    | { mode: 'position'; positionSeconds: number }
    | { mode: 'off' };

// The sleep timer as the senders see it, sent on every change, at its end and
// after each answer to GetCapabilities while one runs
export interface SleepTimerData {
    expired: boolean;
    mode: SleepTimerRequest['mode'];
    // The time played left of a duration, null for the other modes
    remainingSeconds: number | null;
}

// SetPlaybackRate: the receiver clamps the rate to the range it announces
export interface PlaybackRateRequest {
    rate: number;
}

// Messagebus message
export interface BusMessage {
    type: BusMessageType;
    message?: string;
    data?:
        | string
        | CapabilitiesData
        | QueueData
        | QueueRejectedData
        | SleepTimerData;
}

//
// For the old queue stuff
//
export interface ItemIndex {
    item: BaseItemDto;
    index: number;
}

// From commandHandler
export interface PlayRequest {
    startIndex?: number;
    items: BaseItemDto[];
    startPositionTicks?: number;
    mediaSourceId?: string;
    audioStreamIndex?: number;
    subtitleStreamIndex?: number;
    liveStreamId?: string;
}

export interface DisplayRequest {
    ItemId: string;
}

export interface SetIndexRequest {
    index: number;
}

export interface SetRepeatModeRequest {
    RepeatMode: RepeatMode;
}
export interface SeekRequest {
    position: number; // seconds
}

// QueueInsertNext, QueueRemove and QueueMove, each computed on baseVersion
export interface QueueEditRequest {
    baseVersion: number;
    // QueueInsertNext
    items?: BaseItemDto[];
    // QueueRemove and QueueMove: the item at index or from
    id?: string;
    // QueueRemove
    index?: number;
    // QueueMove: the place it leaves and the one it takes
    from?: number;
    to?: number;
}

export interface DataMessage {
    options:
        | PlayRequest
        | DisplayRequest
        | SetIndexRequest
        | SetRepeatModeRequest
        | SeekRequest
        | QueueEditRequest
        | SleepTimerRequest
        | PlaybackRateRequest;
    command: string;
}

type SupportedCommands = Record<string, (data: DataMessage) => void>;
// /From commandHandler

interface SubtitleAppearance {
    dropShadow: TextTrackEdgeType;
    font: string;
    textColor: string;
    textBackground: string;
    textSize: 'smaller' | 'small' | 'large' | 'larger' | 'extralarge';
}

interface StreamInfo {
    tracks?: Track[];
    audioStreamIndex: number | null;
    canClientSeek: boolean;
    canSeek: boolean;
    contentType: string;
    hlsSegmentFormat?: HlsSegmentFormat;
    hlsVideoSegmentFormat?: HlsVideoSegmentFormat;
    isStatic: boolean;
    mediaSource?: MediaSourceInfo;
    playerStartPositionTicks?: number;
    startPositionTicks: number | null;
    streamContainer?: string | null;
    subtitleStreamIndex: number | null;
    subtitleStreamUrl?: string;
    url: string;
}

declare global {
    export interface Window {
        mediaElement: HTMLElement | null;
        playerManager: PlayerManager;
        castReceiverContext: CastReceiverContext;
        repeatMode: RepeatMode;
        reportEventType: 'repeatmodechange';
        subtitleAppearance: SubtitleAppearance;
        MaxBitrate: number | undefined;
        senderId: string | undefined;
        volume: SystemVolumeData;
    }
}

declare module 'chromecast-caf-receiver/cast.framework.messages' {
    // eslint-disable-next-line @typescript-eslint/no-empty-object-type
    interface MediaInformationCustomData extends JellyfinMediaInformationCustomData {}

    interface RequestDataCustomData {
        // A request the receiver sends itself (sendLocalMediaRequest)
        fromReceiver?: boolean;
    }
}

interface JellyfinMediaInformationCustomData {
    audioStreamIndex: number | null;
    canClientSeek: boolean;
    canSeek: boolean;
    itemId: string | undefined;
    liveStreamId: string | null;
    mediaSourceId: string | null;
    playMethod: PlayMethod;
    playSessionId: string;
    runtimeTicks: number | null;
    startPositionTicks: number;
    subtitleStreamIndex: number | null;
}
