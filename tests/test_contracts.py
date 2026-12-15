"""Behavior contracts that must survive structural refactoring."""
import json
import os
from pathlib import Path
import tempfile
import unittest
from unittest.mock import patch

import httpx

from videoreplicator.config import Config, initialize
from videoreplicator.models import ModelClient
from videoreplicator.storage import Store, process_lock, write_json
from videoreplicator.web import create_app


class ContractTests(unittest.TestCase):
    def setUp(self):
        self.temp = tempfile.TemporaryDirectory()
        self.addCleanup(self.temp.cleanup)
        self.root = Path(self.temp.name)
        self.config_path = initialize(self.root / 'config.toml')
        self.config = Config(self.config_path)
        self.store = Store(self.config.data)

    def test_api_routes_and_database_schema(self):
        # After an intended API or schema change, run scripts/update_fixtures.py and review only the diff it makes.
        app =create_app(self.config_path, start_worker=False)
        actual = {
            path: {method: {key: operation[key] for key in ('operationId', 'parameters', 'requestBody', 'responses') if key in operation}
                   for method, operation in methods.items()}
            for path, methods in app.openapi()['paths'].items()
        }
        expected = json.loads((Path(__file__).parent / 'fixtures/api-contract.json').read_text(encoding='utf-8'))
        self.assertEqual(actual, expected['paths'])
        self.assertEqual(app.openapi()['components'], expected['components'])
        with self.store.connect() as con:
            schema = [list(row) for row in con.execute(
                "SELECT name, sql FROM sqlite_master WHERE sql IS NOT NULL ORDER BY name")]
        self.assertEqual(schema, expected['database'])

    def test_video_page_keeps_round_summary_per_video(self):
        active = self.store.save('video', {})
        empty = self.store.save('video', {})
        request = {'video_id': active['id']}
        jobs = [self.store.enqueue('analyze', request) for _ in range(2)]
        latest = max(job['id'] for job in jobs)
        with self.store.connect() as con:
            con.execute("UPDATE jobs SET created_at='2026-01-01'")
        self.store.update_job(latest, status='failed')
        self.store.enqueue('import', {'video_id': empty['id']})
        summaries = {item['id']: (item['round_count'], item['analysis_status'], item['busy'])
                     for item in self.store.video_page()['items']}
        self.assertEqual(summaries, {active['id']: (2, 'failed', True),
                                     empty['id']: (0, 'not_started', False)})

    def test_library_filters_before_pagination_and_links_the_latest_round(self):
        for i in range(14):
            self.store.save("video", {"name": f"排练_{i}.mp4"})
        video = self.store.save("video", {"name": "排练_final.MP4"})
        job = self.store.enqueue("analyze", {"video_id": video["id"]})
        self.store.update_job(job["id"], status="failed")
        self.assertEqual(self.store.video_page(q=".mp4", page=2)["total"], 15)
        self.assertEqual(len(self.store.video_page(q=".mp4", page=2)["items"]), 3)
        result = self.store.video_page(q="排练_", status="failed", page=3)
        self.assertEqual((result["page"], result["total"]), (1, 1))
        self.assertEqual(result["items"][0]["latest_round_id"], job["id"])
        self.assertEqual(self.store.video_page(q="%")["total"], 0)

    def test_work_name_matches_nested_video_jobs_and_mv_project_calls(self):
        video = self.store.save("video", {"name": "雨夜.mp4"})
        analysis = self.store.save("analysis", {}, parent_id=video["id"])
        story = self.store.save("story", {}, parent_id=analysis["id"])
        job = self.store.enqueue("asset", {"story_id": story["id"]})
        project = self.store.root / "mv2" / ("a" * 32)
        write_json(project / "project.json", {"name": "乐队", "song": {"name": "雨夜.mp3"}})
        log = {"id":"call_demo", "role":"vision", "status":"failed", "started_at":"2026-01-01"}
        for owner in (self.store.root / "jobs" / job["id"], project):
            write_json(owner / "calls" / "call_demo.json", log)
        direction_job = self.store.enqueue("mv2_directions", {"project_id": project.name, "version": 1})
        write_json(self.store.root / "jobs" / direction_job["id"] / "calls" / "call_fed.json",
                   dict(log, id="call_fed", started_at="2025-01-01"))
        matches = self.store.calls(q="雨夜", status="failed")
        self.assertEqual({r["source"]["name"] for r in matches["items"]}, {"乐队", "雨夜.mp4"})
        group = "mv2_" + project.name
        self.assertEqual(self.store.calls(q="乐队", mv_record_id=group)["items"][0]["job_id"], group)
        self.assertEqual(self.store.calls(q="乐队", mv_record_id=group)["total"], 2)
        self.assertEqual(self.store.call_folder(group), project)
        self.assertEqual(self.store.calls(q="乐队", status="succeeded")["total"], 0)
        self.assertEqual(self.store.calls(q="另一个作品")["total"], 0)

    def test_job_activity_lists_running_jobs_and_unresolved_failures(self):
        from datetime import datetime, timedelta, timezone
        clock = datetime.now(timezone.utc)
        def job(kind, status, request, error=None):
            nonlocal clock
            clock += timedelta(seconds=1)
            job_id = "job_" + str(clock.timestamp()).replace(".", "")
            with self.store.connect() as con:
                con.execute("INSERT INTO jobs(id,kind,status,created_at,updated_at,progress,request,error) VALUES(?,?,?,?,?,?,?,?)",
                            (job_id, kind, status, clock.isoformat(), clock.isoformat(), "进度", json.dumps(request), error))
            return job_id
        shot = lambda clip, **extra: {"mv_record_id": "mv2_" + "a" * 32, "version": 2, "clip_index": clip,
                                      "clip_inputs": {"images": ["x" * 5000]}, **extra}
        job("video_generation", "failed", shot(0), "502")
        job("video_generation", "succeeded", shot(0))
        open_failure = job("video_generation", "failed", shot(1), "E" * 400)
        resumable = job("video_generation", "failed", shot(2, remote_id="remote"), "lost")
        running = job("analyze", "running", {"video_id": "video_x"})
        activity = self.store.job_activity()
        self.assertEqual([item["id"] for item in activity["active"]], [running])
        self.assertEqual({item["id"] for item in activity["failed"]}, {open_failure, resumable})
        self.assertEqual(activity["counts"], {"active": 1, "failed": 2})
        failure = next(item for item in activity["failed"] if item["id"] == open_failure)
        self.assertEqual(failure["target"], {"mv_record_id": "mv2_" + "a" * 32, "version": 2, "clip_index": 1})
        self.assertEqual(len(failure["error"]), 300)
        self.assertNotIn("request", failure)
        resumed = next(item for item in activity["failed"] if item["id"] == resumable)
        self.assertEqual((resumed["status"], resumed["can_resume_query"]), ("interrupted", True))

    def test_job_decoding_order_and_limit(self):
        jobs = [self.store.enqueue('import', {'path': f'{index}.mp4'}) for index in range(103)]
        self.store.update_job(jobs[-1]['id'], status='failed', error='kept')
        page = self.store.jobs()
        self.assertEqual(len(page), 100)
        self.assertEqual([j['id'] for j in page], [j['id'] for j in reversed(jobs[-100:])])
        self.assertEqual(page[0], self.store.job(jobs[-1]['id']))
        self.assertEqual(page[0]['request'], {'path': '102.mp4'})
        self.assertEqual(page[0]['error'], 'kept')

    def test_legacy_scene_selection_and_retry_migrate_once(self):
        analysis = self.store.save('analysis', {})
        selection = {'0': 'main', '0:1': 'side', '1': 'prop'}
        story = self.store.save('story', {
            'result': {'assets': [{'kind': 'scene'}, {'kind': 'prop'}]},
            'scene_views': {'0': ['front', 'side']}, 'selected_images': selection,
        }, analysis['id'])
        board = self.store.save('storyboard', {'selected_images': selection}, story['id'])
        for image_id, index, view in [('main', 0, 0), ('side', 0, 1), ('prop', 1, 0)]:
            self.store.save('asset', {'asset_index': index, 'view_index': view}, story['id'], image_id)

        # Historical jobs had per-view references and a retry chain, but no group IDs.
        request = {'story_id': story['id'], 'asset_index': 0, 'generate_set': True}
        side = {**request, 'view_index': 1, 'selected_images': {'0': 'main'}}
        jobs = [('first', request, 'succeeded', 'main', None),
                ('failed', side, 'failed', None, None),
                ('retry', side, 'succeeded', 'side', 'failed')]
        with self.store.connect() as con:
            con.execute('PRAGMA user_version=0')
            for job_id, payload, status, result, retry_of in jobs:
                con.execute("INSERT INTO jobs(id,kind,status,created_at,updated_at,progress,request,result_id,retry_of) VALUES (?, 'asset', ?, 't', 't', '', ?, ?, ?)",
                            (job_id, status, json.dumps(payload), result, retry_of))

        migrated = Store(self.config.data)
        group, = migrated.list('scene_group', story['id'])
        self.assertEqual(group['images'], ['main', 'side'])
        self.assertEqual(group['view_count'], 2)
        self.assertEqual(migrated.get(story['id'])['selected_images'], selection)
        self.assertEqual(migrated.get(story['id'])['selected_scene_groups'], {'0': group['id']})
        self.assertEqual(migrated.get(board['id']), board)
        for job_id, payload, status, result, retry_of in jobs:
            job = migrated.job(job_id)
            self.assertEqual((job['status'], job['result_id'], job['retry_of']), (status, result, retry_of))
            self.assertEqual(job['request'], {**payload, 'group_id': group['id']})
        reopened = Store(self.config.data)
        self.assertEqual(reopened.list('scene_group', story['id']), [group])
        # The job indexes arrive with the last migration and opening again changes nothing.
        with reopened.connect() as con:
            self.assertEqual(con.execute('PRAGMA user_version').fetchone()[0], 3)
            names = {row[0] for row in con.execute("SELECT name FROM sqlite_master WHERE type='index'")}
        self.assertLessEqual({'jobs_state', 'jobs_mv_board'}, names)

    def test_round_numbers_survive_legacy_requests_and_failures(self):
        video = self.store.save('video', {'name': 'reference'})
        legacy = self.store.enqueue('analyze', {'video_id': video['id']})
        self.store.update_job(legacy['id'], status='failed')
        current = self.store.new_round(video['id'])
        self.assertEqual([r['round_number'] for r in self.store.rounds(video['id'])], [2, 1])
        with self.assertRaises(ValueError):
            self.store.resume_round(legacy['id'])
        self.store.update_job(current['id'], status='succeeded')
        resumed = self.store.resume_round(legacy['id'])
        self.assertEqual(resumed['id'], legacy['id'])
        self.assertEqual(resumed['status'], 'queued')
        self.assertIsNone(resumed['error'])

    def test_folded_polls_are_counted_before_pagination(self):
        folder = self.store.root / 'jobs/job_test/calls'
        for index in range(61):
            write_json(folder / f'{index}.json', {
                'id': str(index), 'status': 'succeeded', 'role': 'video',
                'tag': 'poll' if index >= 40 else 'submit', 'started_at': f'{index:02}',
            })
        pages = [self.store.calls(page=n, fold_polls=True) for n in (1, 2, 3)]
        self.assertEqual([len(p['items']) for p in pages], [20, 20, 1])
        self.assertEqual(pages[0]['items'][0]['poll_count'], 21)
        self.assertEqual((pages[0]['total'], pages[0]['visible_total']), (61, 41))
        self.assertEqual(self.store.calls()['pages'], 4)

    def test_call_list_derives_interruption_without_changing_log(self):
        job = self.store.enqueue('import', {'path': 'video'})
        self.store.update_job(job['id'], status='failed')
        path = self.store.root / 'jobs' / job['id'] / 'calls/call_test.json'
        write_json(path, {'id': 'call_test', 'status': 'running', 'started_at': '2026-01-01',
                          'request': {'secret': 'private'}, 'response': {'raw': 'private'}})
        page = self.store.calls(job['id'], page=99)
        self.assertEqual(page['page'], 1)
        self.assertEqual(page['items'], [{'id': 'call_test', 'status': 'interrupted',
                                        'started_at': '2026-01-01', 'job_id': job['id']}])
        self.assertEqual(json.loads(path.read_text())['status'], 'running')

    def test_mv_call_with_released_process_lock_is_interrupted(self):
        folder = self.store.root / 'mv-calls/mv_test/mvtrace_test'
        write_json(folder / 'calls/call_test.json', {'id':'call_test', 'status':'running', 'started_at':'2026-01-01'})
        with process_lock(folder / 'active.lock') as acquired:
            self.assertTrue(acquired)
            self.assertEqual(self.store.calls('mvtrace_test', status='running')['total'], 1)
        self.assertEqual(self.store.calls(status='interrupted')['items'][0]['mv_record_id'], 'mv_test')

    def test_call_pages_follow_summary_updates_legacy_files_and_deletions(self):
        job = self.store.enqueue('analyze', {'video_id': 'video_test'})
        owner = self.store.root / 'jobs' / job['id']
        path = owner / 'calls/call_test.json'
        summary = owner / 'call-summaries/call_test.json'
        running = {'id': 'call_test', 'started_at': '2026-01-01', 'status': 'running'}
        write_json(path, {**running, 'request': 'private', 'response': 'full'})
        write_json(summary, {**running, 'usage': {'tokens': 7}})
        page = self.store.calls(job['id'])
        self.assertEqual(page['items'][0]['usage']['tokens'], 7)
        page['items'][0]['usage']['tokens'] = 100
        self.assertEqual(self.store.calls()['items'][0]['usage']['tokens'], 7)
        self.store.update_job(job['id'], status='failed')
        self.assertEqual(self.store.calls(status='interrupted')['total'], 1)
        write_json(path, {**running, 'status': 'failed', 'response': 'full'})
        os.utime(summary, (1, 1))
        expected = {**running, 'status': 'failed', 'job_id': job['id']}
        self.assertEqual(self.store.calls()['items'], [expected])
        path.unlink()
        self.assertEqual(self.store.calls(job['id'])['items'], [])
        write_json(path.with_name('legacy.json'), {**running, 'status': 'succeeded', 'request': {}})
        self.assertEqual(self.store.calls()['items'], [{**expected, 'status': 'succeeded'}])

    def test_model_logs_redact_secrets_preserve_response_and_validation_failure(self):
        self.config.models['vision'] = {'base_url': 'https://mock.test/v1', 'api_key': 'secret-key'}
        settings = {'base_url': 'https://mock.test/v1', 'model': 'vision', 'system_prompt': 'prompt', 'retries': 0}
        client = ModelClient(self.config, 'vision', self.root / 'job', settings=settings)
        response = {'choices': [{'message': {'content': 'secret-key'}, 'finish_reason': 'stop'}]}
        real_client = httpx.Client
        with patch('videoreplicator.models.httpx.Client', side_effect=lambda **kw: real_client(
                **kw, transport=httpx.MockTransport(lambda request: httpx.Response(200, json=response)))):
            self.assertEqual(client.chat('vision-full', [{'type': 'text', 'text': 'secret-key'},
                {'type': 'image_url', 'image_url': {'url': 'data:image/jpeg;base64,ABC'}}]), 'secret-key')
        entry = json.loads(client.last_call.read_text(encoding='utf-8'))
        self.assertEqual(entry['status'], 'succeeded')
        self.assertIn('inline media omitted', json.dumps(entry))
        client.validation_failed(ValueError('invalid secret-key'))
        entry = json.loads(client.last_call.read_text(encoding='utf-8'))
        self.assertTrue(entry['validation_failed'])
        self.assertEqual(entry['status'], 'failed')
        self.assertEqual(client.last_response, response)
        for path in (self.root / 'job').rglob('*.json'):
            self.assertNotIn('secret-key', path.read_text(encoding='utf-8'))


if __name__ == '__main__':
    unittest.main()
