'use strict';

// The operation msg.operation asks for, or undefined to use the node's
// configured one. Requests are lower case ('get', 'bucket-create'). Nodes
// also write msg.operation in upper case ('GET', 'PUT', 'DEL') to say what
// they did, and that label reaches the next node with the msg: it is not a
// request. Any other string, even an unknown one, is returned for the node
// to run or reject.
function requestedOperation(msg) {
  const op = msg.operation;
  if (typeof op !== 'string' || op === '' || op === op.toUpperCase()) {
    return undefined;
  }
  return op;
}

module.exports = { requestedOperation };
