# Interrupted seed: no performance measurement

The fresh integrated 100,000-event seed was deliberately interrupted with exit
status 130 before the 600-tick measurement phase. During seeding, independent
research work identified a real contiguous-prefix defect in the optional
production comparator: filtering a delayed middle queue item could expose a
later sequence. The integrator required the correction and its targeted
regression before freezing the final source inventory.

The retained `partial-seed-before-comparator-prefix-fix.log` is partial admission
progress only. It is not a failed latency target, a complete admission campaign,
or a G6 result. The disposable database was closed by the harness. The subsequent
measurement uses a new complete seed after the corrected runtime is frozen;
no partially seeded or previously reserved queue state is reused.

The runtime inventory also explicitly follows the newly imported optional
`network-runtime.js` identity helper. It is not invoked by ordinary G6 decisions,
but its bytes now join the other imported comparator dependencies in the frozen
inventory.
