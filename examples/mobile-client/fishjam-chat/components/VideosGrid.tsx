import {
  type PeerWithTracks,
  type RemoteTrack,
  RTCView,
  type Track,
  usePeers,
  useVAD,
  Variant,
} from '@fishjam-cloud/react-native-client';
import { useStatistics } from '@fishjam-cloud/react-client/debug';
import React, { memo, useEffect, useMemo, useState } from 'react';
import { Pressable, ScrollView, StyleSheet, Text, View } from 'react-native';

import { BrandColors } from '../utils/Colors';
import { getPeerName } from '../utils/peerName';
import { inboundVideoBytes, kilobitsPerSecond } from '../utils/receivedRate';
import NoCameraView from './NoCameraView';

export type VideoFit = 'cover' | 'contain';

const variantOptions = [
  { variant: Variant.VARIANT_LOW, label: 'Low', id: 'low' },
  { variant: Variant.VARIANT_MEDIUM, label: 'Medium', id: 'medium' },
  { variant: Variant.VARIANT_HIGH, label: 'High', id: 'high' },
] as const;

const getVariantLabel = (variant: Variant | null | undefined) =>
  variantOptions.find((option) => option.variant === variant)?.label ?? 'Auto';

const TrackTile = ({
  track,
  speaking,
  isSelfCamera,
  mirror,
  fit,
  testID,
  accessibilityLabel,
}: {
  track: Track | null;
  speaking: boolean;
  isSelfCamera?: boolean;
  mirror: boolean;
  fit: VideoFit;
  testID: string;
  accessibilityLabel: string;
}) => {
  const mediaStream =
    track?.stream && !track?.metadata?.paused ? track.stream : null;

  return (
    <View
      style={[
        styles.videoWrapper,
        {
          backgroundColor: isSelfCamera
            ? BrandColors.seaBlue60
            : BrandColors.darkBlue60,
          borderColor: speaking
            ? BrandColors.seaBlue80
            : BrandColors.darkBlue100,
          borderWidth: speaking ? 3 : 2,
        },
      ]}>
      {mediaStream ? (
        // Accessible with a label so UI tests can find the video; on its own
        // the testID does not reach the accessibility tree.
        <View
          accessible
          accessibilityLabel={accessibilityLabel}
          testID={testID}
          style={styles.video}>
          <RTCView
            mediaStream={mediaStream}
            objectFit={fit}
            style={styles.video}
            pip={{
              enabled: !!isSelfCamera,
              startAutomatically: true,
              stopAutomatically: true,
              allowsCameraInBackground: true,
            }}
            mirror={mirror}
          />
        </View>
      ) : (
        <View style={styles.noVideoContainer}>
          <Text
            accessible={false}
            style={styles.noVideoText}
            testID={`${testID}-placeholder`}>
            No video
          </Text>
        </View>
      )}
    </View>
  );
};

const ReceivedRate = ({ track }: { track: RemoteTrack }) => {
  const { getStatistics } = useStatistics();
  const [label, setLabel] = useState('Measuring...');
  const webrtcTrackId = track.track?.id;

  useEffect(() => {
    let previous: { bytes: number; at: number } | null = null;
    const interval = setInterval(async () => {
      const report = await getStatistics();
      const bytes = inboundVideoBytes(report, webrtcTrackId);
      const at = Date.now();
      let rate: number | null = null;
      if (bytes !== null && previous) {
        rate = kilobitsPerSecond(
          previous.bytes,
          bytes,
          (at - previous.at) / 1000,
        );
      }
      if (report.size === 0) setLabel('No stats yet');
      else if (bytes === null) setLabel('No video stats');
      else setLabel(rate === null ? 'Measuring...' : `${rate} kb/s`);
      if (bytes !== null) previous = { bytes, at };
    }, 1000);
    return () => clearInterval(interval);
  }, [getStatistics, webrtcTrackId]);

  return (
    <Text
      accessible={false}
      style={styles.receivedQualityLabel}
      testID="received-kbps">
      {label}
    </Text>
  );
};

const PeerName = ({ name, testID }: { name: string; testID: string }) => (
  <Text
    accessible={false}
    style={styles.peerName}
    numberOfLines={1}
    testID={testID}>
    {name}
  </Text>
);

const VariantControls = ({ track }: { track: RemoteTrack }) => (
  <View style={styles.qualityControls}>
    <View style={styles.variantsRow}>
      <Text style={styles.receivedQualityLabel}>Received variant:</Text>
      <Text
        accessible={false}
        style={styles.receivedQualityLabel}
        testID="variant">
        {getVariantLabel(track.encoding)}
      </Text>
    </View>
    <View style={styles.variantsRow}>
      {variantOptions.map(({ variant, label, id }) => {
        const isActive = track.encoding === variant;
        return (
          <Pressable
            key={variant}
            onPress={() => track.setReceivedQuality(variant)}
            style={[
              styles.qualityButton,
              isActive && styles.qualityButtonActive,
            ]}
            testID={`quality-${id}`}
            accessibilityRole="button"
            accessibilityLabel={label}
            accessibilityState={{ selected: isActive }}>
            <Text
              style={[
                styles.qualityButtonText,
                isActive && styles.qualityButtonTextActive,
              ]}>
              {label}
            </Text>
          </Pressable>
        );
      })}
    </View>
  </View>
);

const MutedLabels = ({
  peer,
}: {
  peer: PeerWithTracks<unknown, unknown, RemoteTrack>;
}) => (
  <>
    {peer.cameraTrack?.metadata?.paused && (
      <Text accessible={false} style={styles.mutedLabel} testID="remote-muted">
        Camera muted
      </Text>
    )}
    {peer.microphoneTrack?.metadata?.paused && (
      <Text accessible={false} style={styles.mutedLabel} testID="remote-muted">
        Mic muted
      </Text>
    )}
  </>
);

type TileOptions = { fit: VideoFit; mirror: boolean };

const LocalPeerTracks = memo(function LocalPeerTracks({
  peer,
  fit,
  mirror,
  username,
}: {
  peer: PeerWithTracks<unknown, unknown>;
  username: string;
} & TileOptions) {
  // A new array on every render would make useVAD re-subscribe each time.
  const peerIds = useMemo(() => [peer.id], [peer.id]);
  const speaking = !!useVAD({ peerIds })[peer.id];
  const name = getPeerName(peer, username);

  return (
    <>
      <View style={styles.gridItem}>
        <TrackTile
          track={peer.cameraTrack ?? null}
          speaking={speaking}
          isSelfCamera
          mirror={mirror}
          fit={fit}
          testID="local-video"
          accessibilityLabel="Local video"
        />
        <PeerName name={name} testID="local-name" />
      </View>
      {peer.screenShareVideoTrack && (
        <View style={styles.gridItem}>
          <TrackTile
            track={peer.screenShareVideoTrack}
            speaking={false}
            mirror={false}
            fit="contain"
            testID="local-screen-share"
            accessibilityLabel="Local screen share"
          />
          <PeerName name={`${name} (screen)`} testID="local-screen-name" />
        </View>
      )}
    </>
  );
});

const RemotePeerTracks = memo(function RemotePeerTracks({
  peer,
  fit,
  mirror,
}: { peer: PeerWithTracks<unknown, unknown, RemoteTrack> } & TileOptions) {
  const peerIds = useMemo(() => [peer.id], [peer.id]);
  const speaking = !!useVAD({ peerIds })[peer.id];
  const name = getPeerName(peer);

  return (
    <>
      <View style={styles.gridItem}>
        <TrackTile
          track={peer.cameraTrack ?? null}
          speaking={speaking}
          mirror={mirror}
          fit={fit}
          testID="remote-video"
          accessibilityLabel="Remote video"
        />
        <PeerName name={name} testID="remote-name" />
        <MutedLabels peer={peer} />
        {peer.cameraTrack && <ReceivedRate track={peer.cameraTrack} />}
        {peer.cameraTrack && <VariantControls track={peer.cameraTrack} />}
      </View>
      {peer.screenShareVideoTrack && (
        <View style={styles.gridItem}>
          <TrackTile
            track={peer.screenShareVideoTrack}
            speaking={false}
            mirror={false}
            fit="contain"
            testID="remote-screen-share"
            accessibilityLabel="Remote screen share"
          />
          <PeerName name={`${name} (screen)`} testID="remote-screen-name" />
        </View>
      )}
    </>
  );
});

type VideosGridProps = {
  username: string;
  fit: VideoFit;
  /** Mirrors the local camera; on by default for the front camera. */
  mirrorLocal: boolean;
  /** Mirrors remote cameras (the "Mirror" toggle). */
  mirrorRemote: boolean;
  /** Shown under the tiles, inside the same scroll view. */
  footer?: React.ReactNode;
};

export default function VideosGrid({
  username,
  fit,
  mirrorLocal,
  mirrorRemote,
  footer,
}: VideosGridProps) {
  const { localPeer, remotePeers } = usePeers();

  const hasAnyPeer = localPeer || remotePeers.length > 0;

  return (
    <ScrollView
      contentContainerStyle={styles.contentContainerStyle}
      contentInsetAdjustmentBehavior="automatic"
      keyboardShouldPersistTaps="handled">
      {hasAnyPeer ? (
        <View style={styles.grid}>
          {localPeer && (
            <LocalPeerTracks
              peer={localPeer}
              fit={fit}
              mirror={mirrorLocal}
              username={username}
            />
          )}
          {remotePeers.map((peer) => (
            <RemotePeerTracks
              key={peer.id}
              peer={peer}
              fit={fit}
              mirror={mirrorRemote}
            />
          ))}
        </View>
      ) : (
        <NoCameraView username={username} />
      )}
      {footer}
      <View style={{ height: 100 }} />
    </ScrollView>
  );
}

const styles = StyleSheet.create({
  contentContainerStyle: {
    flexGrow: 1,
    paddingHorizontal: 16,
    paddingTop: 16,
    gap: 16,
  },
  grid: {
    flexDirection: 'row',
    flexWrap: 'wrap',
    gap: 16,
  },
  gridItem: {
    flexGrow: 1,
    flexBasis: '45%',
    gap: 4,
  },
  videoWrapper: {
    aspectRatio: 1,
    borderRadius: 12,
    overflow: 'hidden',
    borderColor: BrandColors.darkBlue100,
    borderWidth: 2,
  },
  video: {
    flex: 1,
  },
  noVideoContainer: {
    flex: 1,
    alignItems: 'center',
    justifyContent: 'center',
  },
  noVideoText: {
    color: BrandColors.darkBlue100,
    fontSize: 14,
  },
  peerName: {
    color: BrandColors.darkBlue100,
    fontSize: 14,
    fontWeight: '600',
  },
  mutedLabel: {
    color: BrandColors.darkBlue80,
    fontSize: 12,
  },
  qualityControls: {
    gap: 6,
    marginTop: 4,
  },
  receivedQualityLabel: {
    color: BrandColors.darkBlue100,
    fontSize: 13,
    fontWeight: '600',
  },
  variantsRow: {
    flexDirection: 'row',
    gap: 8,
  },
  qualityButton: {
    flex: 1,
    alignItems: 'center',
    justifyContent: 'center',
    paddingVertical: 8,
    borderRadius: 999,
    borderWidth: 1,
    borderColor: BrandColors.darkBlue80,
    backgroundColor: BrandColors.darkBlue20,
  },
  qualityButtonActive: {
    borderColor: BrandColors.seaBlue100,
    backgroundColor: BrandColors.seaBlue100,
  },
  qualityButtonText: {
    color: BrandColors.darkBlue100,
    fontSize: 12,
    fontWeight: '600',
  },
  qualityButtonTextActive: {
    color: 'white',
  },
});
