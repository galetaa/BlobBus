// SPDX-License-Identifier: UNLICENSED
pragma solidity 0.8.30;

interface IBlobBusRegistry {
    struct Checkpoint {
        bytes32 appId;
        bytes32 streamId;
        address producer;
        uint64 producerEpoch;
        uint64 lastSequence;
        bytes32 lastEventId;
        uint64 issuedAtMs;
    }

    event BlobBatchPublished(
        bytes32 indexed appId,
        bytes32 indexed versionedHash,
        address indexed publisher,
        uint16 codecVersion,
        uint32 byteLength,
        uint32 messageCount,
        uint8 blobIndex
    );

    event CalldataBatchPublished(
        bytes32 indexed appId,
        bytes32 indexed batchHash,
        address indexed publisher,
        uint16 codecVersion,
        uint32 byteLength,
        uint32 messageCount
    );

    event CheckpointPublished(
        bytes32 indexed checkpointId,
        bytes32 indexed appId,
        address indexed producer,
        bytes32 streamId,
        uint64 producerEpoch,
        uint64 lastSequence,
        bytes32 lastEventId,
        uint64 issuedAtMs,
        address relayer
    );

    error InvalidAppId();
    error UnsupportedCodec(uint16 supplied);
    error InvalidByteLength(uint256 supplied);
    error InvalidMessageCount(uint32 supplied);
    error InvalidBlobIndex(uint8 supplied);
    error MissingBlob();
    error MultipleBlobsNotSupported();
    error InvalidCheckpointFields();
    error InvalidCheckpointSignature();

    function publishBlob(bytes32 appId, uint16 codecVersion, uint32 byteLength, uint32 messageCount, uint8 blobIndex)
        external
        returns (bytes32 versionedHash);

    function publishCalldata(bytes32 appId, uint16 codecVersion, uint32 messageCount, bytes calldata batchBytes)
        external
        returns (bytes32 batchHash);

    function publishCheckpoint(Checkpoint calldata cp, bytes calldata signature) external returns (bytes32 checkpointId);

    function hashCheckpoint(Checkpoint calldata cp) external view returns (bytes32 checkpointId);

    function domainSeparator() external view returns (bytes32);
}
