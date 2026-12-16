import unittest
from journal import Hold, transition

A = dict(key='a'*64, row='b'*64, body='c'*64, attempt='d'*64)
B = dict(A, attempt='e'*64)


class Store(dict):
    def read(self, name):
        return self.get(name)

    def create(self, name, data):
        if name in self:
            raise Hold()
        self[name] = data


class Protocol(unittest.TestCase):
    def setUp(self):
        self.store = Store()
        self.assertEqual(self.run_op(A)['state'], 'reserved')

    def run_op(self, request, action='claim', **kwargs):
        return transition(self.store, dict(request, action=action, **kwargs))

    def test_ambiguous(self):
        for request in (A, B):
            self.assertRaises(Hold, self.run_op, request)
        self.assertRaises(Hold, self.run_op, B, 'release')

    def test_rollback(self):
        self.run_op(A, 'accepted', receipt='local-1')
        for request in (A, B):
            self.assertEqual(self.run_op(request)['receipt'], 'local-1')
        for field in ('body', 'row'):
            self.assertRaises(Hold, self.run_op, dict(B, **{field: '0'*64}))
        self.assertRaises(Hold, self.run_op, A, 'release')

    def test_safe_retry(self):
        self.run_op(A, 'release')
        self.assertRaises(Hold, self.run_op, A)
        self.assertEqual(self.run_op(B)['state'], 'reserved')
        self.assertRaises(Hold, self.run_op, A, 'accepted', receipt='old')
        self.run_op(B, 'refused')
        self.assertRaises(Hold, self.run_op, dict(A, attempt='1'*64))

    def test_storage_failure(self):
        self.store.read = lambda name: (_ for _ in ()).throw(OSError())
        self.assertRaises(OSError, self.run_op, B)

    def test_corrupt_history(self):
        self.run_op(A, 'accepted', receipt='local-1')
        del self.store[A['key']+'/00.start']
        self.assertRaises(Hold, self.run_op, B)

    def test_different_key(self):
        self.assertEqual(self.run_op(dict(A, key='2'*64))['state'], 'reserved')
