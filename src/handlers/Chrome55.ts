import * as sdpTransform from 'sdp-transform';
import type * as SdpTransform from 'sdp-transform';
import { Logger } from '../Logger';
import { EnhancedEventEmitter } from '../enhancedEvents';
import { UnsupportedError } from '../errors';
import * as ortc from '../ortc';
import * as sdpCommonUtils from './sdp/commonUtils';
import * as sdpPlanBUtils from './sdp/planBUtils';
import {
	type HandlerFactory,
	type HandlerEvents,
	type HandlerInterface,
	type HandlerOptions,
	type HandlerSendOptions,
	type HandlerSendResult,
	type HandlerReceiveOptions,
	type HandlerReceiveResult,
	type HandlerSendDataChannelOptions,
	type HandlerSendDataChannelResult,
	type HandlerReceiveDataChannelOptions,
	type HandlerReceiveDataChannelResult,
} from './HandlerInterface';
import { RemoteSdp } from './sdp/RemoteSdp';
import type { IceParameters, DtlsRole } from '../Transport';
import type {
	ExtendedRtpCapabilities,
	MediaKind,
	RtpCapabilities,
	RtpParameters,
} from '../RtpParameters';
import type { SctpStreamParameters } from '../SctpParameters';

const logger = new Logger('Chrome55');

const NAME = 'Chrome55';
const SCTP_NUM_STREAMS = 1024;

interface LegacyPeerConnection extends RTCPeerConnection {
	addStream(stream: MediaStream): void;
	getRemoteStreams(): MediaStream[];
}

export class Chrome55
	extends EnhancedEventEmitter<HandlerEvents>
	implements HandlerInterface
{
	private readonly _direction: 'send' | 'recv';
	private readonly _remoteSdp: RemoteSdp;
	private readonly _getSendExtendedRtpCapabilities: (
		nativeSendRtpCapabilities: RtpCapabilities
	) => ExtendedRtpCapabilities;
	private readonly _sctpMaxReceiveMessageSize?: number;
	private readonly _sctpStreamCount: number;
	private _closed = false;
	// Initial server side DTLS role. If not 'auto', it will force the opposite
	// value in client side.
	private _forcedLocalDtlsRole?: DtlsRole;
	// RTCPeerConnection instance.
	private readonly _pc: LegacyPeerConnection;
	// Local stream for sending.
	private readonly _sendStream = new MediaStream();
	// Map of sending MediaStreamTracks indexed by localId.
	private readonly _mapSendLocalIdTrack: Map<
		string,
		{ track: MediaStreamTrack; rtpSender?: RTCRtpSender }
	> = new Map();
	// Next sending localId.
	private _nextSendLocalId = 0;
	// Map of MID, RTP parameters and RTCRtpReceiver indexed by local id.
	// Value is an Object with mid, rtpParameters and rtpReceiver.
	private readonly _mapRecvLocalIdInfo: Map<
		string,
		{
			mid: string;
			rtpParameters: RtpParameters;
		}
	> = new Map();
	// Whether a DataChannel m=application section has been created.
	private _hasDataChannelMediaSection = false;
	// Sending DataChannel id value counter. Incremented for each new DataChannel.
	private _nextSendSctpStreamId = 0;
	// Got transport local and remote parameters.
	private _transportReady = false;

	static createFactory(): HandlerFactory {
		return {
			name: NAME,
			factory: options => new Chrome55(options),
			getNativeRtpCapabilities: async () => {
				const configuration: RTCConfiguration & { sdpSemantics: string } = {
					iceServers: [],
					iceTransportPolicy: 'all',
					bundlePolicy: 'max-bundle',
					rtcpMuxPolicy: 'require',
					sdpSemantics: 'plan-b',
				};
				const pc = new RTCPeerConnection(configuration);

				try {
					const offer = await pc.createOffer({
						offerToReceiveAudio: true,
						offerToReceiveVideo: true,
					});

					return Chrome55.getLocalRtpCapabilities(
						sdpTransform.parse(offer.sdp!)
					);
				} finally {
					pc.close();
				}
			},
		};
	}

	private static getLocalRtpCapabilities(
		sdpObject: SdpTransform.SessionDescription
	): RtpCapabilities {
		const capabilities = sdpCommonUtils.extractRtpCapabilities({ sdpObject });

		ortc.validateAndNormalizeRtpCapabilities(capabilities);

		return capabilities;
	}

	private constructor({
		direction,
		iceParameters,
		iceCandidates,
		dtlsParameters,
		sctpParameters,
		iceServers,
		iceTransportPolicy,
		additionalSettings,
		getSendExtendedRtpCapabilities,
	}: HandlerOptions) {
		super();

		this._direction = direction;
		this._getSendExtendedRtpCapabilities = getSendExtendedRtpCapabilities;
		this._sctpMaxReceiveMessageSize = sctpParameters?.maxSendMessageSize;
		this._sctpStreamCount = sctpParameters?.MIS || SCTP_NUM_STREAMS;

		this._remoteSdp = new RemoteSdp({
			iceParameters,
			iceCandidates,
			dtlsParameters,
			sctpParameters,
			planB: true,
		});

		if (dtlsParameters.role && dtlsParameters.role !== 'auto') {
			this._forcedLocalDtlsRole =
				dtlsParameters.role === 'server' ? 'client' : 'server';
		}

		const configuration: RTCConfiguration & { sdpSemantics: string } = {
			iceServers: iceServers ?? [],
			iceTransportPolicy: iceTransportPolicy ?? 'all',
			bundlePolicy: 'max-bundle',
			rtcpMuxPolicy: 'require',
			...additionalSettings,
			sdpSemantics: 'plan-b',
		};

		this._pc = new RTCPeerConnection(configuration) as LegacyPeerConnection;

		this._pc.addEventListener('icegatheringstatechange', () => {
			this.emit('@icegatheringstatechange', this._pc.iceGatheringState);
		});

		this._pc.addEventListener(
			'icecandidateerror',
			(event: RTCPeerConnectionIceErrorEvent) => {
				this.emit('@icecandidateerror', event);
			}
		);

		if (this._pc.connectionState) {
			this._pc.addEventListener('connectionstatechange', () => {
				this.emit('@connectionstatechange', this._pc.connectionState);
			});
		} else {
			this._pc.addEventListener('iceconnectionstatechange', () => {
				logger.warn(
					'constructor() | pc.connectionState not supported, using pc.iceConnectionState'
				);

				switch (this._pc.iceConnectionState) {
					case 'checking': {
						this.emit('@connectionstatechange', 'connecting');

						break;
					}

					case 'connected':
					case 'completed': {
						this.emit('@connectionstatechange', 'connected');

						break;
					}

					case 'failed': {
						this.emit('@connectionstatechange', 'failed');

						break;
					}

					case 'disconnected': {
						this.emit('@connectionstatechange', 'disconnected');

						break;
					}

					case 'closed': {
						this.emit('@connectionstatechange', 'closed');

						break;
					}
				}
			});
		}
	}

	get name(): string {
		return NAME;
	}

	override close(): void {
		if (this._closed) {
			return;
		}

		this._closed = true;

		try {
			this._pc.close();
		} catch (error) {}

		this.emit('@close');
		super.close();
	}

	async updateIceServers(iceServers: RTCIceServer[]): Promise<void> {
		logger.debug('updateIceServers()');

		const configuration = this._pc.getConfiguration();

		configuration.iceServers = iceServers;

		this._pc.setConfiguration(configuration);
	}

	async restartIce(iceParameters: IceParameters): Promise<void> {
		logger.debug('restartIce()');

		// Provide the remote SDP handler with new remote ICE parameters.
		this._remoteSdp.updateIceParameters(iceParameters);

		if (!this._transportReady) {
			return;
		}

		if (this._direction === 'send') {
			const offer = await this._pc.createOffer({ iceRestart: true });

			logger.debug(
				'restartIce() | calling pc.setLocalDescription() [offer:%o]',
				offer
			);

			await this._pc.setLocalDescription(offer);

			const answer = { type: 'answer' as const, sdp: this._remoteSdp.getSdp() };

			logger.debug(
				'restartIce() | calling pc.setRemoteDescription() [answer:%o]',
				answer
			);

			await this._pc.setRemoteDescription(answer);
		} else {
			const offer = { type: 'offer' as const, sdp: this._remoteSdp.getSdp() };

			logger.debug(
				'restartIce() | calling pc.setRemoteDescription() [offer:%o]',
				offer
			);

			await this._pc.setRemoteDescription(offer);

			const answer = await this._pc.createAnswer();

			logger.debug(
				'restartIce() | calling pc.setLocalDescription() [answer:%o]',
				answer
			);

			await this._pc.setLocalDescription(answer);
		}
	}

	async getTransportStats(): Promise<RTCStatsReport> {
		return this._pc.getStats();
	}

	async send({
		track,
		encodings,
		codecOptions,
		codec,
		onRtpSender,
	}: HandlerSendOptions): Promise<HandlerSendResult> {
		this.assertSendDirection();

		logger.debug('send() [kind:%s, track.id:%s]', track.kind, track.id);

		if (codec) {
			logger.warn(
				'send() | codec selection is not available in %s handler',
				this.name
			);
		}

		this._sendStream.addTrack(track);

		let rtpSender: RTCRtpSender | undefined;

		try {
			if (typeof this._pc.addTrack === 'function') {
				rtpSender = this._pc.addTrack(track, this._sendStream);
				onRtpSender?.(rtpSender);
			} else {
				this._pc.addStream(this._sendStream);
			}

			let offer = await this._pc.createOffer();
			let localSdpObject = sdpTransform.parse(offer.sdp!);

			if (localSdpObject.extmapAllowMixed) {
				this._remoteSdp.setSessionExtmapAllowMixed();
			}

			const kind = track.kind as MediaKind;
			const extendedRtpCapabilities = this._getSendExtendedRtpCapabilities(
				Chrome55.getLocalRtpCapabilities(localSdpObject)
			);
			const sendingRtpParameters = ortc.getSendingRtpParameters(
				kind,
				extendedRtpCapabilities
			);
			const sendingRemoteRtpParameters = ortc.getSendingRemoteRtpParameters(
				kind,
				extendedRtpCapabilities
			);

			sendingRtpParameters.codecs = ortc.reduceCodecs(
				sendingRtpParameters.codecs
			);
			sendingRemoteRtpParameters.codecs = ortc.reduceCodecs(
				sendingRemoteRtpParameters.codecs
			);

			if (!this._transportReady) {
				await this.setupTransport({
					localDtlsRole: this._forcedLocalDtlsRole ?? 'client',
					localSdpObject,
				});
			}

			if (track.kind === 'video' && encodings && encodings.length > 1) {
				logger.debug('send() | enabling simulcast');

				const offerMediaObject = localSdpObject.media.find(
					m => m.type === 'video'
				)!;

				sdpPlanBUtils.addLegacySimulcast({
					offerMediaObject,
					track,
					numStreams: encodings.length,
				});

				offer = {
					type: 'offer' as const,
					sdp: sdpTransform.write(localSdpObject),
				};
			}

			logger.debug(
				'send() | calling pc.setLocalDescription() [offer:%o]',
				offer
			);

			await this._pc.setLocalDescription(offer);

			localSdpObject = sdpTransform.parse(this._pc.localDescription!.sdp);
			const offerMediaObject = localSdpObject.media.find(m => m.type === kind)!;

			// Set RTCP CNAME.
			sendingRtpParameters.rtcp!.cname = sdpCommonUtils.getCname({
				offerMediaObject,
			});

			// Set RTP encodings.
			sendingRtpParameters.encodings = sdpPlanBUtils.getRtpEncodings({
				offerMediaObject,
				track,
			});

			// Complete encodings with given values.
			if (encodings) {
				for (let idx = 0; idx < sendingRtpParameters.encodings.length; ++idx) {
					if (encodings[idx]) {
						Object.assign(sendingRtpParameters.encodings[idx]!, encodings[idx]);
					}
				}
			}

			// If VP8 and there is effective simulcast, add scalabilityMode to each
			// encoding.
			if (
				sendingRtpParameters.encodings.length > 1 &&
				sendingRtpParameters.codecs[0]!.mimeType.toLowerCase() === 'video/vp8'
			) {
				for (const encoding of sendingRtpParameters.encodings) {
					encoding.scalabilityMode = 'L1T3';
				}
			}

			this._remoteSdp.send({
				offerMediaObject,
				offerRtpParameters: sendingRtpParameters,
				answerRtpParameters: sendingRemoteRtpParameters,
				codecOptions,
			});

			const answer = { type: 'answer' as const, sdp: this._remoteSdp.getSdp() };

			logger.debug(
				'send() | calling pc.setRemoteDescription() [answer:%o]',
				answer
			);

			await this._pc.setRemoteDescription(answer);

			const localId = String(this._nextSendLocalId);

			this._nextSendLocalId++;

			// Insert into the map.
			this._mapSendLocalIdTrack.set(localId, { track, rtpSender });

			return {
				localId,
				rtpParameters: sendingRtpParameters,
				rtpSender,
			};
		} catch (error) {
			if (this._pc.signalingState === 'have-local-offer') {
				try {
					await this._pc.setLocalDescription({ type: 'rollback' });
				} catch (rollbackError) {}
			}

			try {
				this.removeSendingTrack(track, rtpSender);
			} catch (cleanupError) {}

			throw error;
		}
	}

	async stopSending(localId: string): Promise<void> {
		this.assertSendDirection();

		logger.debug('stopSending() [localId:%s]', localId);

		const trackInfo = this._mapSendLocalIdTrack.get(localId);

		if (!trackInfo) {
			throw new Error('track not found');
		}

		const { track, rtpSender } = trackInfo;

		this._mapSendLocalIdTrack.delete(localId);
		this.removeSendingTrack(track, rtpSender);

		const offer = await this._pc.createOffer();

		logger.debug(
			'stopSending() | calling pc.setLocalDescription() [offer:%o]',
			offer
		);

		try {
			await this._pc.setLocalDescription(offer);
		} catch (error) {
			// NOTE: If there are no sending tracks, setLocalDescription() will fail with
			// "Failed to create channels". If so, ignore it.
			if (this._sendStream.getTracks().length === 0) {
				logger.warn(
					'stopSending() | ignoring expected error due no sending tracks: %s',
					(error as Error).toString()
				);

				return;
			}

			throw error;
		}

		if (this._pc.signalingState === 'stable') {
			return;
		}

		const answer = { type: 'answer' as const, sdp: this._remoteSdp.getSdp() };

		logger.debug(
			'stopSending() | calling pc.setRemoteDescription() [answer:%o]',
			answer
		);

		await this._pc.setRemoteDescription(answer);
	}

	// eslint-disable-next-line @typescript-eslint/no-unused-vars
	async pauseSending(localId: string): Promise<void> {
		// Unimplemented.
	}

	// eslint-disable-next-line @typescript-eslint/no-unused-vars
	async resumeSending(localId: string): Promise<void> {
		// Unimplemented.
	}

	async replaceTrack(
		// eslint-disable-next-line @typescript-eslint/no-unused-vars
		localId: string,
		// eslint-disable-next-line @typescript-eslint/no-unused-vars
		track: MediaStreamTrack | null
	): Promise<void> {
		throw new UnsupportedError('not implemented');
	}

	async setMaxSpatialLayer(
		// eslint-disable-next-line @typescript-eslint/no-unused-vars
		localId: string,
		// eslint-disable-next-line @typescript-eslint/no-unused-vars
		spatialLayer: number
	): Promise<void> {
		throw new UnsupportedError(' not implemented');
	}

	async setRtpEncodingParameters(
		// eslint-disable-next-line @typescript-eslint/no-unused-vars
		localId: string,
		// eslint-disable-next-line @typescript-eslint/no-unused-vars
		params: Partial<RTCRtpEncodingParameters>
	): Promise<void> {
		throw new UnsupportedError('not supported');
	}

	// eslint-disable-next-line @typescript-eslint/no-unused-vars
	async getSenderStats(localId: string): Promise<RTCStatsReport> {
		throw new UnsupportedError('not implemented');
	}

	async sendDataChannel({
		sctpStreamParameters: {
			ordered,
			maxPacketLifeTime,
			maxRetransmits,
			label,
			protocol,
		},
	}: HandlerSendDataChannelOptions): Promise<HandlerSendDataChannelResult> {
		this.assertSendDirection();

		const options = {
			negotiated: true,
			id: this._nextSendSctpStreamId,
			ordered,
			maxPacketLifeTime,
			maxRetransmitTime: maxPacketLifeTime, // NOTE: Old spec.
			maxRetransmits,
			protocol,
		};

		logger.debug('sendDataChannel() [options:%o]', options);

		const dataChannel = this._pc.createDataChannel(label ?? '', options);

		// Increase next id.
		this._nextSendSctpStreamId =
			++this._nextSendSctpStreamId % this._sctpStreamCount;

		// If this is the first DataChannel we need to create the SDP answer with
		// m=application section.
		if (!this._hasDataChannelMediaSection) {
			const offer = await this._pc.createOffer();
			const localSdpObject = sdpTransform.parse(offer.sdp!);
			const offerMediaObject = localSdpObject.media.find(
				m => m.type === 'application'
			)!;

			if (!this._transportReady) {
				await this.setupTransport({
					localDtlsRole: this._forcedLocalDtlsRole ?? 'client',
					localSdpObject,
				});
			}

			logger.debug(
				'sendDataChannel() | calling pc.setLocalDescription() [offer:%o]',
				offer
			);

			await this._pc.setLocalDescription(offer);

			this._remoteSdp.sendSctpAssociation({ offerMediaObject });

			const answer = { type: 'answer' as const, sdp: this._remoteSdp.getSdp() };

			logger.debug(
				'sendDataChannel() | calling pc.setRemoteDescription() [answer:%o]',
				answer
			);

			await this._pc.setRemoteDescription(answer);

			this._hasDataChannelMediaSection = true;
		}

		const sctpStreamParameters: SctpStreamParameters = {
			streamId: options.id,
			ordered: options.ordered,
			maxPacketLifeTime: options.maxPacketLifeTime,
			maxRetransmits: options.maxRetransmits,
		};

		return { dataChannel, sctpStreamParameters };
	}

	async receive(
		optionsList: HandlerReceiveOptions[]
	): Promise<HandlerReceiveResult[]> {
		this.assertRecvDirection();

		const results: HandlerReceiveResult[] = [];

		for (const options of optionsList) {
			const { trackId, kind, rtpParameters, streamId } = options;

			logger.debug('receive() [trackId:%s, kind:%s]', trackId, kind);

			const mid = kind;

			this._remoteSdp.receive({
				mid,
				kind,
				offerRtpParameters: rtpParameters,
				streamId: streamId ?? rtpParameters.rtcp?.cname ?? '-',
				trackId,
			});
		}

		const offer = { type: 'offer' as const, sdp: this._remoteSdp.getSdp() };

		logger.debug(
			'receive() | calling pc.setRemoteDescription() [offer:%o]',
			offer
		);

		await this._pc.setRemoteDescription(offer);

		let answer = await this._pc.createAnswer();
		const localSdpObject = sdpTransform.parse(answer.sdp!);

		for (const options of optionsList) {
			const { kind, rtpParameters } = options;
			const mid = kind;
			const answerMediaObject = localSdpObject.media.find(
				m => String(m.mid) === mid
			)!;

			// May need to modify codec parameters in the answer based on codec
			// parameters in the offer.
			sdpCommonUtils.applyCodecParameters({
				offerRtpParameters: rtpParameters,
				answerMediaObject,
			});
		}

		answer = {
			type: 'answer' as const,
			sdp: sdpTransform.write(localSdpObject),
		};

		if (!this._transportReady) {
			await this.setupTransport({
				localDtlsRole: this._forcedLocalDtlsRole ?? 'client',
				localSdpObject,
			});
		}

		logger.debug(
			'receive() | calling pc.setLocalDescription() [answer:%o]',
			answer
		);

		await this._pc.setLocalDescription(answer);

		for (const options of optionsList) {
			const { kind, trackId, rtpParameters } = options;
			const mid = kind;
			const localId = trackId;
			const streamId = options.streamId ?? rtpParameters.rtcp?.cname ?? '-';
			const stream = this._pc.getRemoteStreams().find(s => s.id === streamId);
			const track = stream?.getTrackById(localId);

			if (!track) {
				throw new Error('remote track not found');
			}

			// Insert into the map.
			this._mapRecvLocalIdInfo.set(localId, { mid, rtpParameters });

			const rtpReceiver = this._pc
				.getReceivers?.()
				.find(receiver => receiver.track === track);

			if (rtpReceiver) {
				options.onRtpReceiver?.(rtpReceiver);
			}

			results.push({ localId, track, rtpReceiver });
		}

		return results;
	}

	async stopReceiving(localIds: string[]): Promise<void> {
		this.assertRecvDirection();

		for (const localId of localIds) {
			logger.debug('stopReceiving() [localId:%s]', localId);

			const trackInfo = this._mapRecvLocalIdInfo.get(localId);

			if (!trackInfo) {
				continue;
			}

			this._mapRecvLocalIdInfo.delete(localId);
			this._remoteSdp.planBStopReceiving(
				trackInfo.mid,
				trackInfo.rtpParameters
			);
		}

		const offer = { type: 'offer' as const, sdp: this._remoteSdp.getSdp() };

		logger.debug(
			'stopReceiving() | calling pc.setRemoteDescription() [offer:%o]',
			offer
		);

		await this._pc.setRemoteDescription(offer);

		const answer = await this._pc.createAnswer();

		logger.debug(
			'stopReceiving() | calling pc.setLocalDescription() [answer:%o]',
			answer
		);

		await this._pc.setLocalDescription(answer);
	}

	async pauseReceiving(
		// eslint-disable-next-line @typescript-eslint/no-unused-vars
		localIds: string[]
	): Promise<void> {
		// Unimplemented.
	}

	async resumeReceiving(
		// eslint-disable-next-line @typescript-eslint/no-unused-vars
		localIds: string[]
	): Promise<void> {
		// Unimplemented.
	}

	// eslint-disable-next-line @typescript-eslint/no-unused-vars
	async getReceiverStats(localId: string): Promise<RTCStatsReport> {
		throw new UnsupportedError('not implemented');
	}

	async receiveDataChannel({
		sctpStreamParameters,
		label,
		protocol,
	}: HandlerReceiveDataChannelOptions): Promise<HandlerReceiveDataChannelResult> {
		this.assertRecvDirection();

		const { streamId, ordered, maxPacketLifeTime, maxRetransmits } =
			sctpStreamParameters;

		const options = {
			negotiated: true,
			id: streamId,
			ordered,
			maxPacketLifeTime,
			maxRetransmitTime: maxPacketLifeTime, // NOTE: Old spec.
			maxRetransmits,
			protocol,
		};

		logger.debug('receiveDataChannel() [options:%o]', options);

		const dataChannel = this._pc.createDataChannel(label ?? '', options);

		// If this is the first DataChannel we need to create the SDP offer with
		// m=application section.
		if (!this._hasDataChannelMediaSection) {
			this._remoteSdp.receiveSctpAssociation();

			const offer = { type: 'offer' as const, sdp: this._remoteSdp.getSdp() };

			logger.debug(
				'receiveDataChannel() | calling pc.setRemoteDescription() [offer:%o]',
				offer
			);

			await this._pc.setRemoteDescription(offer);

			const answer = await this._pc.createAnswer();

			if (!this._transportReady) {
				const localSdpObject = sdpTransform.parse(answer.sdp!);

				await this.setupTransport({
					localDtlsRole: this._forcedLocalDtlsRole ?? 'client',
					localSdpObject,
				});
			}

			logger.debug(
				'receiveDataChannel() | calling pc.setRemoteDescription() [answer:%o]',
				answer
			);

			await this._pc.setLocalDescription(answer);

			this._hasDataChannelMediaSection = true;
		}

		return { dataChannel };
	}

	getDataChannelMaxMessageSize(): number | undefined {
		return this._sctpMaxReceiveMessageSize;
	}

	private removeSendingTrack(
		track: MediaStreamTrack,
		rtpSender?: RTCRtpSender
	): void {
		this._sendStream.removeTrack(track);

		if (rtpSender) {
			this._pc.removeTrack(rtpSender);
		} else if (typeof this._pc.addTrack !== 'function') {
			this._pc.addStream(this._sendStream);
		}
	}

	private async setupTransport({
		localDtlsRole,
		localSdpObject,
	}: {
		localDtlsRole: DtlsRole;
		localSdpObject?: SdpTransform.SessionDescription;
	}): Promise<void> {
		if (!localSdpObject) {
			localSdpObject = sdpTransform.parse(this._pc.localDescription!.sdp);
		}

		// Get our local DTLS parameters.
		const dtlsParameters = sdpCommonUtils.extractDtlsParameters({
			sdpObject: localSdpObject,
		});

		// Set our DTLS role.
		dtlsParameters.role = localDtlsRole;

		// Update the remote DTLS role in the SDP.
		this._remoteSdp.updateDtlsRole(
			localDtlsRole === 'client' ? 'server' : 'client'
		);

		// Need to tell the remote transport about our parameters.
		await new Promise<void>((resolve, reject) => {
			this.safeEmit('@connect', { dtlsParameters }, resolve, reject);
		});

		this._transportReady = true;
	}

	private assertSendDirection(): void {
		if (this._direction !== 'send') {
			throw new Error(
				'method can just be called for handlers with "send" direction'
			);
		}
	}

	private assertRecvDirection(): void {
		if (this._direction !== 'recv') {
			throw new Error(
				'method can just be called for handlers with "recv" direction'
			);
		}
	}
}
