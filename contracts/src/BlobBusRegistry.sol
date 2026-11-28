// SPDX-License-Identifier: UNLICENSED
pragma solidity 0.8.30;

import {EIP712} from "@openzeppelin/contracts/utils/cryptography/EIP712.sol";
import {ECDSA} from "@openzeppelin/contracts/utils/cryptography/ECDSA.sol";
import {IBlobBusRegistry} from "./IBlobBusRegistry.sol";

contract BlobBusRegistry is IBlobBusRegistry, EIP712 {
    bytes32 private constant CHECKPOINT_TYPEHASH = keccak256(
        "Checkpoint(bytes32 appId,bytes32 streamId,address producer,uint64 producerEpoch,uint64 lastSequence,bytes32 lastEventId,uint64 issuedAtMs)"
    );

    constructor() EIP712("BlobBus", "1") {}

    function checkHeader(bytes32 appId, uint16 codec, uint256 length, uint32 count) private pure {
        if (appId == 0) revert InvalidAppId();
        if (codec != 1) revert UnsupportedCodec(codec);
        if (length == 0 || length > 126972) revert InvalidByteLength(length);
        if (count == 0 || count > 256) revert InvalidMessageCount(count);
    }

    function publishBlob(bytes32 appId, uint16 codecVersion, uint32 byteLength, uint32 messageCount, uint8 blobIndex)
        external
        returns (bytes32 versionedHash)
    {
        checkHeader(appId, codecVersion, byteLength, messageCount);
        if (blobIndex != 0) revert InvalidBlobIndex(blobIndex);
        versionedHash = blobhash(0);
        if (versionedHash == 0) revert MissingBlob();
        if (blobhash(1) != 0) revert MultipleBlobsNotSupported();
        emit BlobBatchPublished(appId, versionedHash, msg.sender, codecVersion, byteLength, messageCount, blobIndex);
    }

    function publishCalldata(bytes32 appId, uint16 codecVersion, uint32 messageCount, bytes calldata batchBytes)
        external
        returns (bytes32 batchHash)
    {
        checkHeader(appId, codecVersion, batchBytes.length, messageCount);
        batchHash = keccak256(batchBytes);
        emit CalldataBatchPublished(appId, batchHash, msg.sender, codecVersion, uint32(batchBytes.length), messageCount);
    }

    function domainSeparator() external view returns (bytes32) {
        return _domainSeparatorV4();
    }

    function hashCheckpoint(Checkpoint calldata cp) public view returns (bytes32) {
        return _hashTypedDataV4(keccak256(abi.encode(CHECKPOINT_TYPEHASH, cp)));
    }

    function publishCheckpoint(Checkpoint calldata cp, bytes calldata signature)
        external
        returns (bytes32 checkpointId)
    {
        if (
            cp.appId == 0 || cp.streamId == 0 || cp.producer == address(0)
                || (cp.lastSequence == 0) != (cp.lastEventId == 0)
        ) revert InvalidCheckpointFields();
        checkpointId = hashCheckpoint(cp);
        (address recovered, ECDSA.RecoverError err,) = ECDSA.tryRecover(checkpointId, signature);
        if (err != ECDSA.RecoverError.NoError || recovered != cp.producer) revert InvalidCheckpointSignature();
        emit CheckpointPublished(
            checkpointId,
            cp.appId,
            cp.producer,
            cp.streamId,
            cp.producerEpoch,
            cp.lastSequence,
            cp.lastEventId,
            cp.issuedAtMs,
            msg.sender
        );
    }
}
