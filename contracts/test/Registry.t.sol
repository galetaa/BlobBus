// SPDX-License-Identifier: UNLICENSED
pragma solidity 0.8.30;

import {BlobBusRegistry} from "../src/BlobBusRegistry.sol";
import {IBlobBusRegistry} from "../src/IBlobBusRegistry.sol";

interface Vm {
    function blobhashes(bytes32[] calldata hashes) external;
    function expectRevert(bytes calldata data) external;
    function expectEmit(bool, bool, bool, bool, address) external;
    function sign(uint256 key, bytes32 digest) external returns (uint8, bytes32, bytes32);
    function addr(uint256 key) external returns (address);
    function chainId(uint256 id) external;
    function etch(address target, bytes calldata code) external;
}

abstract contract RegistryFixture {
    Vm internal constant vm = Vm(address(uint160(uint256(keccak256("hevm cheat code")))));
    BlobBusRegistry internal registry = new BlobBusRegistry();
    bytes32 internal constant APP = bytes32(uint256(1));
}

contract RegistryTest is RegistryFixture {
    function testBlobLogAndCardinality() external {
        bytes32 hash = bytes32(uint256(1) << 248 | 23);
        vm.expectRevert(abi.encodeWithSelector(IBlobBusRegistry.MissingBlob.selector));
        registry.publishBlob(APP, 1, 800, 1, 0);
        bytes32[] memory hashes = new bytes32[](1);
        hashes[0] = hash;
        vm.blobhashes(hashes);
        vm.expectEmit(true, true, true, true, address(registry));
        emit IBlobBusRegistry.BlobBatchPublished(APP, hash, address(this), 1, 800, 1, 0);
        require(registry.publishBlob(APP, 1, 800, 1, 0) == hash);
        hashes = new bytes32[](2);
        hashes[0] = hash;
        hashes[1] = hash;
        vm.blobhashes(hashes);
        vm.expectRevert(abi.encodeWithSelector(IBlobBusRegistry.MultipleBlobsNotSupported.selector));
        registry.publishBlob(APP, 1, 800, 1, 0);
    }

    function testHeaderValidationOrder() external {
        vm.expectRevert(abi.encodeWithSelector(IBlobBusRegistry.InvalidAppId.selector));
        registry.publishBlob(0, 2, 0, 0, 7);
        vm.expectRevert(abi.encodeWithSelector(IBlobBusRegistry.UnsupportedCodec.selector, uint16(2)));
        registry.publishBlob(APP, 2, 0, 0, 7);
        vm.expectRevert(abi.encodeWithSelector(IBlobBusRegistry.InvalidByteLength.selector, uint256(0)));
        registry.publishCalldata(APP, 1, 0, "");
        vm.expectRevert(abi.encodeWithSelector(IBlobBusRegistry.InvalidByteLength.selector, uint256(126973)));
        registry.publishBlob(APP, 1, 126973, 0, 7);
        vm.expectRevert(abi.encodeWithSelector(IBlobBusRegistry.InvalidMessageCount.selector, uint32(257)));
        registry.publishBlob(APP, 1, 1, 257, 7);
        vm.expectRevert(abi.encodeWithSelector(IBlobBusRegistry.InvalidBlobIndex.selector, uint8(7)));
        registry.publishBlob(APP, 1, 1, 256, 7);
    }

    function testFuzzCalldataHash(bytes calldata data) external {
        if (data.length == 0 || data.length > 126972) return;
        bytes32 expected = keccak256(data);
        vm.expectEmit(true, true, true, true, address(registry));
        emit IBlobBusRegistry.CalldataBatchPublished(APP, expected, address(this), 1, uint32(data.length), 1);
        require(registry.publishCalldata(APP, 1, 1, data) == expected);
    }

    function testCheckpointReplayAndValidation() external {
        IBlobBusRegistry.Checkpoint memory cp = IBlobBusRegistry.Checkpoint(APP, APP, vm.addr(1), 0, 0, 0, 70);
        bytes32 digest = registry.hashCheckpoint(cp);
        (uint8 v, bytes32 r, bytes32 s) = vm.sign(1, digest);
        bytes memory signature = abi.encodePacked(r, s, v);
        vm.expectEmit(true, true, true, true, address(registry));
        emit IBlobBusRegistry.CheckpointPublished(digest, APP, cp.producer, APP, 0, 0, 0, 70, address(this));
        require(registry.publishCheckpoint(cp, signature) == digest);
        require(registry.publishCheckpoint(cp, signature) == digest);
        cp.lastSequence = 1;
        vm.expectRevert(abi.encodeWithSelector(IBlobBusRegistry.InvalidCheckpointFields.selector));
        registry.publishCheckpoint(cp, "");
        cp.lastEventId = APP;
        vm.expectRevert(abi.encodeWithSelector(IBlobBusRegistry.InvalidCheckpointSignature.selector));
        registry.publishCheckpoint(cp, signature);
        cp.lastSequence = 0;
        cp.lastEventId = 0;
        for (uint256 i; i < 3; ++i) {
            bytes memory bad = i == 0
                ? abi.encodePacked(r, s)
                : i == 1 ? abi.encodePacked(r, s, uint8(0)) : abi.encodePacked(r, bytes32(type(uint256).max), v);
            vm.expectRevert(abi.encodeWithSelector(IBlobBusRegistry.InvalidCheckpointSignature.selector));
            registry.publishCheckpoint(cp, bad);
        }
    }
}
