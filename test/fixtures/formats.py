"""Makes formats.json: messages written by other libraries than this one.

    pip install fastavro grpcio-tools && python test/fixtures/formats.py
"""

import base64
import datetime
import decimal
import io
import json
import pathlib
import tempfile
import uuid

import fastavro
from google.protobuf import descriptor_pb2, message_factory, descriptor_pool
from grpc_tools import protoc

here = pathlib.Path(__file__).parent


def hexed(schema, value):
    out = io.BytesIO()
    fastavro.schemaless_writer(out, fastavro.parse_schema(json.loads(json.dumps(schema))), value)
    return out.getvalue().hex()


utc = datetime.timezone.utc
nullable = lambda t: ["null", t]
avro = {
    "type": "record",
    "name": "Event",
    "namespace": "test",
    "fields": [
        {"name": "id", "type": "long"},
        {"name": "name", "type": nullable("string"), "default": None},
        {"name": "ok", "type": "boolean"},
        {"name": "ratio", "type": "double"},
        {"name": "small", "type": "float"},
        {"name": "raw", "type": "bytes"},
        {"name": "color", "type": {"type": "enum", "name": "Color", "symbols": ["RED", "GREEN"]}},
        {"name": "tags", "type": {"type": "array", "items": "string"}},
        {"name": "counts", "type": {"type": "map", "values": "int"}},
        {"name": "inner", "type": {"type": "record", "name": "Inner", "fields": [{"name": "x", "type": "int"}, {"name": "y", "type": nullable("string")}]}},
        {"name": "price", "type": {"type": "bytes", "logicalType": "decimal", "precision": 10, "scale": 2}},
        {"name": "day", "type": {"type": "int", "logicalType": "date"}},
        {"name": "clock", "type": {"type": "long", "logicalType": "time-micros"}},
        {"name": "at", "type": {"type": "long", "logicalType": "timestamp-millis"}},
        {"name": "exact", "type": {"type": "long", "logicalType": "timestamp-micros"}},
    ],
}
event = {
    "id": -(2**53) - 1,
    "name": "naïve",
    "ok": True,
    "ratio": 0.1,
    "small": 1.5,
    "raw": b"\x00\xff",
    "color": "GREEN",
    "tags": ["a", ""],
    "counts": {"k": -1},
    "inner": {"x": 7, "y": None},
    "price": decimal.Decimal("-12.34"),
    "day": datetime.date(1969, 12, 31),
    "clock": datetime.time(1, 2, 3, 4),
    "at": datetime.datetime(2024, 2, 29, 1, 2, 3, 456000, tzinfo=utc),
    "exact": datetime.datetime(1960, 1, 1, 0, 0, 0, 1, tzinfo=utc),
}
old = {"type": "record", "name": "Row", "fields": [{"name": "id", "type": "int"}, {"name": "gone", "type": "string"}, {"name": "n", "type": "int"}]}
new = {"type": "record", "name": "Row", "fields": [{"name": "n", "type": "long"}, {"name": "id", "type": "int"}, {"name": "added", "type": "string", "default": "none"}]}

proto = """
syntax = "proto3";
package test;
import "google/protobuf/timestamp.proto";
message Inner { int32 x = 1; optional string y = 2; }
message Event {
  int64 id = 1;
  string name = 2;
  bool ok = 3;
  double ratio = 4;
  bytes raw = 5;
  repeated sint32 numbers = 6;
  repeated string tags = 7;
  Inner inner = 8;
  enum Color { RED = 0; GREEN = 1; }
  Color color = 9;
  map<string, int32> counts = 10;
  google.protobuf.Timestamp at = 11;
  uint64 big = 12;
  oneof either { int32 left = 13; string right = 14; }
}
"""
with tempfile.TemporaryDirectory() as d:
    (pathlib.Path(d) / "event.proto").write_text(proto)
    import grpc_tools

    include = pathlib.Path(grpc_tools.__file__).parent / "_proto"
    assert protoc.main(["protoc", f"-I{d}", f"-I{include}", "--include_imports", f"--descriptor_set_out={d}/set", "event.proto"]) == 0
    descriptors = (pathlib.Path(d) / "set").read_bytes()
files = descriptor_pb2.FileDescriptorSet.FromString(descriptors)
pool = descriptor_pool.DescriptorPool()
for f in files.file:
    pool.Add(f)
Event = message_factory.GetMessageClass(pool.FindMessageTypeByName("test.Event"))
m = Event(id=-5, name="naïve", ok=True, ratio=0.1, raw=b"\x00\xff", numbers=[1, -2, 300], tags=["a", ""], color=1, counts={"k": -1}, big=2**64 - 1, right="r")
m.inner.x = 7
m.at.FromDatetime(datetime.datetime(2024, 2, 29, 1, 2, 3, 456000))

(here / "formats.json").write_text(
    json.dumps(
        {
            "avro": {"schema": avro, "message": hexed(avro, event)},
            "evolution": {"old": old, "new": new, "oldMessage": hexed(old, {"id": 1, "gone": "x", "n": 5}), "newMessage": hexed(new, {"id": 2, "n": 2**40, "added": "y"})},
            "protobuf": {"proto": proto, "descriptors": base64.b64encode(descriptors).decode(), "message": m.SerializeToString().hex(), "empty": Event().SerializeToString().hex()},
        },
        indent="\t",
    )
    + "\n"
)
