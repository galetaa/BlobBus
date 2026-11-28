import { parseAbi, toEventSelector } from 'viem'
export const publicationEvents = parseAbi([
  'event BlobBatchPublished(bytes32 indexed appId,bytes32 indexed versionedHash,address indexed publisher,uint16 codecVersion,uint32 byteLength,uint32 messageCount,uint8 blobIndex)',
  'event CalldataBatchPublished(bytes32 indexed appId,bytes32 indexed batchHash,address indexed publisher,uint16 codecVersion,uint32 byteLength,uint32 messageCount)',
  'event CheckpointPublished(bytes32 indexed checkpointId,bytes32 indexed appId,address indexed producer,bytes32 streamId,uint64 producerEpoch,uint64 lastSequence,bytes32 lastEventId,uint64 issuedAtMs,address relayer)',
])
export const publicationTopics = publicationEvents.map((e) =>
  toEventSelector(e),
)

export const batchTopics = publicationTopics.slice(0, 2)
export const checkpointTopic = toEventSelector(publicationEvents[2])
export const checkpointAbi = parseAbi([
  'function publishCheckpoint((bytes32 appId,bytes32 streamId,address producer,uint64 producerEpoch,uint64 lastSequence,bytes32 lastEventId,uint64 issuedAtMs) cp,bytes signature) returns (bytes32 checkpointId)',
])
