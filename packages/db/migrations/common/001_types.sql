-- Use integral numeric with an explicit bound. A numeric(p,0) typmod would
-- round a fractional input before the domain check could reject it.
CREATE DOMAIN bb_uint64 AS numeric CHECK (VALUE BETWEEN 0 AND 18446744073709551615 AND VALUE=trunc(VALUE));
CREATE DOMAIN bb_uint256 AS numeric CHECK (VALUE BETWEEN 0 AND
  115792089237316195423570985008687907853269984665640564039457584007913129639935 AND VALUE=trunc(VALUE));
CREATE DOMAIN bb_address AS bytea CHECK (octet_length(VALUE)=20);
CREATE DOMAIN bb_bytes32 AS bytea CHECK (octet_length(VALUE)=32);
CREATE DOMAIN bb_signature65 AS bytea CHECK (octet_length(VALUE)=65);
