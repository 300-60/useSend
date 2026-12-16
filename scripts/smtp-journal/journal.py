"""Reference SMTP receipt protocol. Storage must be outside the restore domain."""
import re

DIGEST = re.compile(r'[a-f0-9]{64}')
RECEIPT = re.compile(r'[a-zA-Z0-9._:@-]{1,256}')


class Hold(Exception):
    """The caller must keep the submission on hold for manual reconciliation."""


def require(value):
    if not value:
        raise Hold()


def transition(store, request):
    """Store.read returns None only on confirmed absence. Store.create is atomic.

    Never reissue permission on a repeat, including a replay of the same nonce.
    All transitions are immutable. A release permits a new attempt only after
    an explicit pre-acceptance refusal. Nothing expires on a clock.
    """
    action = request['action']
    require(action in ('claim', 'accepted', 'release', 'refused'))
    identity = {k: request[k] for k in ('key', 'body', 'row')}
    attempt = request['attempt']
    require(all(DIGEST.fullmatch(s) for s in [*identity.values(), attempt]))
    reply = {**identity, 'attempt': attempt}
    require(set(request) == set(reply) | {'action'} |
            ({'receipt'} if action == 'accepted' else set()))
    if action == 'accepted':
        require(RECEIPT.fullmatch(request['receipt']))
        reply['receipt'] = request['receipt']

    for number in range(16):
        prefix = f"{identity['key']}/{number:02d}"
        start = store.read(prefix + '.start')
        end = store.read(prefix + '.end')
        if start is None:
            require(end is None and action == 'claim')
            store.create(prefix + '.start', reply)
            return {**reply, 'state': 'reserved'}
        require(all(start.get(k) == v for k, v in identity.items()))
        require(DIGEST.fullmatch(start['attempt']))
        if end is None:
            require(action != 'claim' and attempt == start['attempt'])
            result = {**reply, 'state': action}
            store.create(prefix + '.end', result)
            return result
        require(all(end.get(k) == v for k, v in start.items()))
        if end['state'] == 'release':
            require(attempt != start['attempt'])
            continue
        require(action == 'claim' and end['state'] == 'accepted')
        require(RECEIPT.fullmatch(end['receipt']))
        return {**reply, 'state': 'accepted', 'receipt': end['receipt']}
    raise Hold()
