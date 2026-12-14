import type { Speaker } from '../../api/hooks/useSpeakers'

/**
 * A speaker's display label: the user-given name, else a numbered fallback
 * from the diarization id (`speaker_0` → "Speaker 1"), so unnamed speakers
 * stay distinguishable in pickers and headers instead of all reading
 * "Unnamed speaker".
 */
export function speakerLabel(speaker: Pick<Speaker, 'name' | 'provider_identifier'>): string {
  if (speaker.name) return speaker.name
  const index = speaker.provider_identifier?.match(/(\d+)$/)?.[1]
  return index !== undefined ? `Speaker ${Number(index) + 1}` : 'Unnamed speaker'
}
