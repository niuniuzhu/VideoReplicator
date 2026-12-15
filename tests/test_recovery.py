import sqlite3
import tempfile
import unittest
from pathlib import Path
from unittest.mock import patch

from videoreplicator.config import Config, initialize
from videoreplicator.service import Service


class RecoveryTests(unittest.TestCase):
    def setUp(self):
        temp = tempfile.TemporaryDirectory()
        self.addCleanup(temp.cleanup)
        self.root = Path(temp.name)
        self.config = Config(initialize(self.root / 'config.toml'))
        self.service = Service(self.config)

    def run_worker(self):
        waits = []
        def wait(delay):
            waits.append(delay)
            if len(waits) == 3:
                self.service.stopping.set()
        with patch.object(self.service.stopping, 'wait', side_effect=wait):
            self.service.work()
        return waits

    def test_worker_recovers_queue_database_failure(self):
        job = self.service.store.enqueue('import', {})
        original = self.service.store.next_job
        calls = 0
        def next_job(lane=None):
            nonlocal calls
            calls += 1
            if calls == 1:
                raise sqlite3.OperationalError('locked')
            return original(lane)
        with patch.object(self.service.store, 'next_job', side_effect=next_job), \
             patch.object(self.service, 'import_video', return_value={'id': 'result'}) as handler:
            self.run_worker()
        self.assertEqual(self.service.store.job(job['id'])['status'], 'succeeded')
        handler.assert_called_once()

    def test_worker_does_not_repeat_handler_after_status_write_failure(self):
        job = self.service.store.enqueue('import', {})
        original = self.service.store.update_job
        def update(job_id, **values):
            if values.get('status') in ('succeeded', 'failed'):
                raise sqlite3.OperationalError('disk failure')
            return original(job_id, **values)
        with patch.object(self.service.store, 'update_job', side_effect=update), \
             patch.object(self.service, 'import_video', return_value={'id': 'result'}) as handler:
            self.run_worker()
        handler.assert_called_once()
        self.assertEqual(self.service.store.job(job['id'])['status'], 'interrupted')

    def test_worker_persistent_database_failure_waits_and_stops(self):
        with patch.object(self.service.store, 'next_job', side_effect=sqlite3.OperationalError('locked')):
            waits = self.run_worker()
        self.assertEqual(len(waits), 3)
        self.assertTrue(all(1 <= delay <= 30 for delay in waits))

    def test_running_write_failure_never_starts_handler_before_persistence(self):
        job = self.service.store.enqueue('import', {})
        original = self.service.store.update_job
        attempts = 0
        def update(job_id, **values):
            nonlocal attempts
            if values.get('status') == 'running':
                attempts += 1
                if attempts == 1:
                    raise sqlite3.OperationalError('locked')
            return original(job_id, **values)
        with patch.object(self.service.store, 'update_job', side_effect=update), \
             patch.object(self.service, 'import_video', return_value={'id': 'result'}) as handler:
            self.run_worker()
        handler.assert_called_once()
        self.assertEqual(self.service.store.job(job['id'])['status'], 'succeeded')

    def test_preview_failure_preserves_local_source(self):
        source = self.root / 'local.mp4'
        source.write_bytes(b'original')
        job = self.service.store.enqueue('import', {'path': str(source)})
        with patch('videoreplicator.service.media.probe', return_value={'duration': 1}), \
             patch('videoreplicator.service.media.run', side_effect=ValueError('preview failed')):
            with self.assertRaisesRegex(ValueError, 'preview failed'):
                self.service.import_video(job['request'], self.config, self.root, job['id'])
        self.assertEqual(source.read_bytes(), b'original')
        self.assertEqual(list((self.config.data / 'videos').iterdir()), [])

    def test_failed_media_cleans_only_new_directory_and_keeps_retry_source(self):
        for stage in ('preview', 'cover'):
            with self.subTest(stage=stage):
                source = self.config.data / 'uploads' / (stage + '.mp4')
                source.parent.mkdir(exist_ok=True)
                source.write_bytes(b'original bytes')
                other = self.config.data / 'videos' / 'existing'
                other.mkdir(parents=True, exist_ok=True)
                (other / 'keep').write_text('keep')
                job = self.service.store.enqueue('import', {'staged': self.service.store.relative(source), 'name': source.name})
                with patch('videoreplicator.service.media.probe', return_value={'duration': 1}), \
                     patch('videoreplicator.service.media.run', side_effect=ValueError('preview failed') if stage == 'preview' else None), \
                     patch('videoreplicator.service.media.frame', side_effect=ValueError('cover failed')):
                    with self.assertRaisesRegex(ValueError, stage):
                        self.service.import_video(job['request'], self.config, self.root, job['id'])
                self.assertEqual(source.read_bytes(), b'original bytes')
                self.assertEqual(list(other.parent.iterdir()), [other])
                self.assertEqual(self.service.store.list('video'), [])

    def test_database_save_failure_preserves_media_for_uncertain_commit(self):
        source = self.root / 'source.mp4'
        source.write_bytes(b'original')
        job = self.service.store.enqueue('import', {'path': str(source)})
        with patch('videoreplicator.service.media.probe', return_value={'duration': 1}), \
             patch('videoreplicator.service.media.run'), patch('videoreplicator.service.media.frame'), \
             patch.object(self.service.store, 'save', side_effect=sqlite3.OperationalError('commit uncertain')):
            with self.assertRaises(sqlite3.OperationalError):
                self.service.import_video(job['request'], self.config, self.root, job['id'])
        self.assertTrue(list(self.config.data.glob('videos/*/original.mp4')))
        self.assertEqual(source.read_bytes(), b'original')
