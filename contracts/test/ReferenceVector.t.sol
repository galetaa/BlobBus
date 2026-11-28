// SPDX-License-Identifier: UNLICENSED
pragma solidity 0.8.30;
import {RegistryFixture} from "./Registry.t.sol";
import {IBlobBusRegistry} from "../src/IBlobBusRegistry.sol";

contract ReferenceVectorTest is RegistryFixture {
    struct Record {
        address producer;
        bytes32 streamId;
        uint64 producerEpoch;
        uint64 sequence;
        bytes32 previousEventId;
        bytes32 schemaId;
        uint32 eventType;
        uint64 createdAtMs;
        uint8 serviceClass;
        bytes payload;
        bytes signature;
    }
    address constant TARGET = 0x1111111111111111111111111111111111111111;
    address constant PRODUCER = 0x7E5F4552091A69125d5DfCb7b8C2659029395Bdf;
    bytes32 constant APP_ID = bytes32(type(uint256).max / 15 * 2);
    bytes32 constant STREAM = bytes32(type(uint256).max / 15 * 3);
    bytes32 constant SCHEMA = bytes32(type(uint256).max / 15 * 4);
    bytes32 constant EVENT = 0x7152dc00e365ba09ce917baff07a6fea663e101728bd48beb915e072040448ea;
    bytes32 constant R = 0x0a35f9129ae2a9d179909c2b359af19c50c7d625e879c2869e562d545fc83b4e;
    bytes32 constant S = 0x11c81087c0062132dd2255b592d92655d138298bfbe00e84b9d816808a42fb30;

    function setUp() external {
        vm.chainId(31337);
        vm.etch(TARGET, address(registry).code);
    }

    function testAppendixCEventCheckpointAndLane() external {
        bytes32 domain = IBlobBusRegistry(TARGET).domainSeparator();
        require(domain == 0x3f4306ea341c2d00ff057dbb095dda1f88969ebd1942d982e44e4b9761638413);
        bytes32 typeHash = keccak256(
            "Event(bytes32 appId,bytes32 streamId,address producer,uint64 producerEpoch,uint64 sequence,bytes32 previousEventId,bytes32 schemaId,uint32 eventType,uint64 createdAtMs,uint8 serviceClass,bytes32 payloadHash)"
        );
        bytes32 structHash = keccak256(
            abi.encode(
                typeHash,
                APP_ID,
                STREAM,
                PRODUCER,
                0,
                1,
                bytes32(0),
                SCHEMA,
                1,
                1700000000000,
                2,
                keccak256(hex"deadbeef")
            )
        );
        require(keccak256(abi.encodePacked(hex"1901", domain, structHash)) == EVENT);
        require(ecrecover(EVENT, 28, R, S) == PRODUCER);
        require(
            keccak256(abi.encode(block.chainid, TARGET, APP_ID, PRODUCER, 0, STREAM))
                == 0x32880a391c09f38c31799ca093b73275f7372deca9cf7e4089c5d14953c71588
        );
        IBlobBusRegistry.Checkpoint memory cp =
            IBlobBusRegistry.Checkpoint(APP_ID, STREAM, PRODUCER, 0, 1, EVENT, 1700000001000);
        bytes memory sig =
            hex"46051c5cf7e68e2722bdb8dc5f81c09e434c23e1e750d7f9e1bee886f72eec4a2745d9926c017bb68dbda0fd866aae4918ad4ca994b96b662cf9803d673852a61c";
        require(
            IBlobBusRegistry(TARGET).publishCheckpoint(cp, sig)
                == 0x91927d3e3f77e87d54ccf7f7b86de5aff7ad2945ca96cf04daff3ca73c7e9cd3
        );
    }

    function testAppendixCABI() external pure {
        Record[] memory records = new Record[](1);
        records[0] =
            Record(
            PRODUCER, STREAM, 0, 1, 0, SCHEMA, 1, 1700000000000, 2, hex"deadbeef", abi.encodePacked(R, S, uint8(28))
        );
        bytes memory batch = abi.encode(bytes8("BLOBBUS1"), uint16(1), uint256(31337), TARGET, APP_ID, records);
        require(batch.length == 800);
        require(keccak256(batch) == 0xda8faa6bee60880a65c7c813d05d8c66fc791809f7ba0db91ccbd8e3036ef61d);
    }
}
