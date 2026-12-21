'use strict';

const { headers: natsHeaders } = require('@nats-io/nats-core');

// NATS headers -> plain object for msg.headers. Takes a MsgHdrs or the plain
// {name: values[]} record that object-store watch and list entries carry. One
// value stays a string, several become an array. Header names come from the
// network: Object.fromEntries defines own keys, so a "__proto__" header is an
// ordinary key and never sets the object's prototype.
function fromNats(hdrs) {
  if (!hdrs) return {};
  const entries = Symbol.iterator in hdrs ? hdrs : Object.entries(hdrs);
  return Object.fromEntries(
    Array.from(entries, ([key, values]) => [
      key,
      Array.isArray(values) && values.length === 1 ? values[0] : values,
    ])
  );
}

// Plain object (msg.headers, static headers, object metadata) -> MsgHdrs, or
// undefined when there is nothing to send (no keys, or only empty arrays).
// Only own keys are read. An array value is sent as several values of one
// header, the inverse of fromNats(). Names and values are validated by
// nats.js: a name with a space or ':' and a value with CR/LF throw.
function toNats(obj) {
  if (!obj || typeof obj !== 'object') return undefined;
  let hdrs;
  for (const [key, value] of Object.entries(obj)) {
    for (const v of Array.isArray(value) ? value : [value]) {
      hdrs ??= natsHeaders();
      hdrs.append(key, String(v));
    }
  }
  return hdrs;
}

// ObjectInfo -> plain object for msg.info. put/get/info return an
// ObjectInfoImpl whose fields are getters (a spread copies only its private
// `info`/`hdrs`), while watch and list return the raw JSON record, so every
// field is read by name.
function objectInfo(info) {
  return {
    name: info.name,
    description: info.description,
    bucket: info.bucket,
    nuid: info.nuid,
    size: info.size,
    chunks: info.chunks,
    digest: info.digest,
    mtime: info.mtime,
    deleted: Boolean(info.deleted),
    revision: info.revision,
    options: info.options,
    metadata: info.metadata,
    headers: fromNats(info.headers),
  };
}

module.exports = { fromNats, toNats, objectInfo };
