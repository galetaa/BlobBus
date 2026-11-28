// SPDX-License-Identifier: UNLICENSED
pragma solidity 0.8.30;

import {IBlobBusRegistry} from "../src/IBlobBusRegistry.sol";

// T-CHAIN-011 fixture. Exercise a Registry log from both creation and a call to this contract.
contract PublicationRelay {
    constructor(IBlobBusRegistry registry, bytes32 appId, bytes memory batch) {
        registry.publishCalldata(appId, 1, 1, batch);
    }

    function relay(IBlobBusRegistry registry, bytes32 appId, bytes calldata batch) external {
        registry.publishCalldata(appId, 1, 1, batch);
    }
}
