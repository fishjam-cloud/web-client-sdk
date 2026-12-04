import type { RoomType, VideoCodec } from '@fishjam-cloud/react-native-client';

export type CodecChoice = 'default' | VideoCodec;

export const ROOM_TYPE_OPTIONS: { value: RoomType; label: string }[] = [
  { value: 'conference', label: 'Conference' },
  { value: 'audio_only', label: 'Audio only' },
  { value: 'livestream', label: 'Livestream' },
];

export const CODEC_OPTIONS: { value: CodecChoice; label: string }[] = [
  { value: 'default', label: 'Default' },
  { value: 'vp8', label: 'VP8' },
  { value: 'h264', label: 'H264' },
];

export function parseRoomType(value: string | undefined): RoomType {
  return (
    ROOM_TYPE_OPTIONS.find((option) => option.value === value)?.value ??
    'conference'
  );
}

export function parseCodec(value: string | undefined): VideoCodec | undefined {
  return value === 'vp8' || value === 'h264' ? value : undefined;
}
