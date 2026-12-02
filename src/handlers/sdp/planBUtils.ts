import type { MediaDescription } from 'sdp-transform';
import type { RtpEncodingParameters } from '../../RtpParameters';

export function getRtpEncodings({
	offerMediaObject,
	track,
}: {
	offerMediaObject: MediaDescription;
	track: MediaStreamTrack;
}): RtpEncodingParameters[] {
	const ssrcs: Set<number> = new Set();

	for (const line of offerMediaObject.ssrcs ?? []) {
		if (line.attribute !== 'msid') {
			continue;
		}

		const trackId = line.value?.split(' ')[1];

		if (trackId === track.id) {
			ssrcs.add(line.id);
		}
	}

	if (ssrcs.size === 0) {
		throw new Error(
			`a=ssrc line with msid information not found [track.id:${track.id}]`
		);
	}

	const ssrcToRtxSsrc: Map<number, number | null> = new Map();

	// First assume RTX is used.
	for (const line of offerMediaObject.ssrcGroups ?? []) {
		if (line.semantics !== 'FID') {
			continue;
		}

		const [ssrc, rtxSsrc] = line.ssrcs.split(/\s+/).map(Number);

		if (ssrc !== undefined && rtxSsrc && ssrcs.has(ssrc)) {
			// Remove both the SSRC and RTX SSRC from the set so later we know that they
			// are already handled.
			ssrcs.delete(ssrc);
			ssrcs.delete(rtxSsrc);

			// Add to the map.
			ssrcToRtxSsrc.set(ssrc, rtxSsrc);
		}
	}

	// If the set of SSRCs is not empty it means that RTX is not being used, so take
	// media SSRCs from there.
	for (const ssrc of ssrcs) {
		// Add to the map.
		ssrcToRtxSsrc.set(ssrc, null);
	}

	const encodings: RtpEncodingParameters[] = [];

	for (const [ssrc, rtxSsrc] of ssrcToRtxSsrc) {
		const encoding: RtpEncodingParameters = { ssrc };

		if (rtxSsrc) {
			encoding.rtx = { ssrc: rtxSsrc };
		}

		encodings.push(encoding);
	}

	return encodings;
}

/**
 * Adds multi-ssrc based simulcast into the given SDP media section offer.
 */
export function addLegacySimulcast({
	offerMediaObject,
	track,
	numStreams,
}: {
	offerMediaObject: MediaDescription;
	track: MediaStreamTrack;
	numStreams: number;
}): void {
	if (numStreams <= 1) {
		throw new TypeError('numStreams must be greater than 1');
	}

	const ssrcMsidLine = offerMediaObject.ssrcs?.find(
		line => line.attribute === 'msid' && line.value?.split(' ')[1] === track.id
	);

	if (!ssrcMsidLine) {
		throw new Error(
			`a=ssrc line with msid information not found [track.id:${track.id}]`
		);
	}

	const firstSsrc = ssrcMsidLine.id;
	const streamId = ssrcMsidLine.value!.split(' ')[0];
	const rtxGroup = offerMediaObject.ssrcGroups?.find(
		line =>
			line.semantics === 'FID' &&
			Number(line.ssrcs.split(/\s+/)[0]) === firstSsrc
	);
	const firstRtxSsrc = rtxGroup && Number(rtxGroup.ssrcs.split(/\s+/)[1]);
	const ssrcCnameLine = offerMediaObject.ssrcs?.find(
		line => line.attribute === 'cname' && line.id === firstSsrc
	);

	if (!ssrcCnameLine) {
		throw new Error(
			`a=ssrc line with cname information not found [track.id:${track.id}]`
		);
	}

	const cname = ssrcCnameLine.value;
	const ssrcs = [];
	const rtxSsrcs = [];

	for (let i = 0; i < numStreams; ++i) {
		ssrcs.push(firstSsrc + i);

		if (firstRtxSsrc) {
			rtxSsrcs.push(firstRtxSsrc + i);
		}
	}

	offerMediaObject.ssrcGroups = offerMediaObject.ssrcGroups ?? [];
	offerMediaObject.ssrcs = offerMediaObject.ssrcs ?? [];

	offerMediaObject.ssrcGroups.push({
		semantics: 'SIM',
		ssrcs: ssrcs.join(' '),
	});

	for (const ssrc of ssrcs) {
		offerMediaObject.ssrcs.push({
			id: ssrc,
			attribute: 'cname',
			value: cname,
		});

		offerMediaObject.ssrcs.push({
			id: ssrc,
			attribute: 'msid',
			value: `${streamId} ${track.id}`,
		});
	}

	for (let i = 0; i < rtxSsrcs.length; ++i) {
		const ssrc = ssrcs[i];
		const rtxSsrc = rtxSsrcs[i]!;

		offerMediaObject.ssrcs.push({
			id: rtxSsrc,
			attribute: 'cname',
			value: cname,
		});

		offerMediaObject.ssrcs.push({
			id: rtxSsrc,
			attribute: 'msid',
			value: `${streamId} ${track.id}`,
		});

		offerMediaObject.ssrcGroups.push({
			semantics: 'FID',
			ssrcs: `${ssrc} ${rtxSsrc}`,
		});
	}
}
