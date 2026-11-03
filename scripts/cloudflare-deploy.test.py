#!/usr/bin/env python3
"""Regression checks for Cloudflare deployment; no network or external dependencies."""
import contextlib
import importlib.util
import io
import json
from pathlib import Path
import shutil
import tempfile
import tomllib
import unittest
from unittest.mock import patch

SPEC = importlib.util.spec_from_file_location('cloudflare_deploy', Path(__file__).with_name('cloudflare-deploy.py'))
deploy = importlib.util.module_from_spec(SPEC)
SPEC.loader.exec_module(deploy)


class DeploymentChecks(unittest.TestCase):
    def setUp(self):
        self.temporary = tempfile.TemporaryDirectory()
        self.addCleanup(self.temporary.cleanup)
        self.root = Path(self.temporary.name)
        self.files = deploy.migration_files()
        self.database = deploy.LocalDatabase()
        self.output = io.StringIO()
        self.addCleanup(self.database.connection.close)

    def migrate(self, files=None):
        with contextlib.redirect_stdout(self.output):
            deploy.migrate(self.database, files or self.files)

    def test_fresh_database_and_repeat(self):
        self.migrate()
        ledger = self.database.query(f'SELECT * FROM {deploy.LEDGER}')
        self.assertEqual(len(ledger), len(self.files))
        self.assertIn('latest_chapter_id', deploy.columns(self.database, 'manga_shelf'))
        with patch.object(self.database, 'batch', wraps=self.database.batch) as batches:
            self.migrate()
            batches.assert_not_called()
        self.assertEqual(ledger, self.database.query(f'SELECT * FROM {deploy.LEDGER}'))

    def test_legacy_database_preserves_data_and_repairs_missing_columns(self):
        # Simulate a previously initialized database with no deployment ledger.
        for path in self.files:
            self.database.batch(deploy.prepare_migration(self.database, path))
        for column in ('latest_chapter_id', 'latest_chapter_name', 'latest_chapter_count', 'unread_chapter_count'):
            self.database.query(f'ALTER TABLE manga_shelf DROP COLUMN {column}')
        self.database.query("INSERT INTO users(username,password_hash,role,created_at) VALUES ('test','hash','owner',1)")
        self.database.query("INSERT INTO notifications(id,username,type,title,message,timestamp) VALUES ('n','test','custom_type','t','m',1)")
        self.database.query("INSERT INTO music_v2_history(username,song_id,source,name,artist,last_played_at,created_at,updated_at,sort_order) VALUES ('test','s','src','song','artist',1,1,1,777)")
        self.migrate()
        self.assertEqual(self.database.query('SELECT sort_order FROM music_v2_history')[0]['sort_order'], 777)
        self.assertEqual(self.database.query('SELECT type FROM notifications')[0]['type'], 'custom_type')
        self.assertIn('unread_chapter_count', deploy.columns(self.database, 'manga_shelf'))

    def test_real_sql_failure_aborts_and_rolls_back_entire_migration(self):
        self.migrate()
        bad = self.root / '999_bad.sql'
        bad.write_text('CREATE TABLE failure_probe (id TEXT); INSERT INTO failure_probe VALUES (\'x\'); INVALID SQL;')
        with self.assertRaisesRegex(RuntimeError, '999_bad.sql'):
            self.migrate(self.files + [bad])
        self.assertFalse(self.database.query("SELECT name FROM sqlite_master WHERE name='failure_probe'"))
        self.assertFalse(self.database.query(f'SELECT filename FROM {deploy.LEDGER} WHERE filename=?', (bad.name,)))

    def test_changed_applied_migration_fails(self):
        self.migrate()
        changed = self.root / self.files[0].name
        changed.write_text(self.files[0].read_text() + '\n-- changed\n')
        with self.assertRaisesRegex(ValueError, 'Applied migration changed'):
            self.migrate([changed] + self.files[1:])

    def test_verification_detects_missing_column(self):
        self.migrate()
        self.database.query('ALTER TABLE play_records DROP COLUMN is_duanju')
        with self.assertRaisesRegex(ValueError, 'play_records.is_duanju'):
            deploy.verify_schema(self.database, self.files)

    def config_env(self):
        shutil.copy(deploy.ROOT / 'wrangler.toml', self.root / 'wrangler.toml')
        return {'CLOUDFLARE_ACCOUNT_ID': 'a' * 32, 'CLOUDFLARE_API_TOKEN': 'dummy-api-token',
                'D1_DATABASE_ID': '11111111-2222-3333-4444-555555555555', 'USERNAME': 'admin',
                'PASSWORD': 'Long_Secret_$(touch NEVER_EXECUTE)\"\\\nsecond line',
                'CRON_PASSWORD': 'a' * 32, 'NEXT_PUBLIC_STORAGE_TYPE': 'd1',
                'NEXT_PUBLIC_SITE_NAME': 'Title "quoted" \\ path\nnext line',
                'TMDB_API_KEY': 'private-api-key', 'UPSTASH_TOKEN': 'private-upstash-token',
                'VARS': 'FOO=bar\nCUSTOM_SECRET=private-custom-token\nENABLE_TVBOX_SUBSCRIBE=true',
                'GITHUB_ENV': str(self.root / 'github-env'), 'GITHUB_OUTPUT': str(self.root / 'github-output')}

    def test_configuration_escapes_vars_and_separates_all_runtime_secrets(self):
        env = self.config_env()
        with contextlib.redirect_stdout(self.output):
            names = deploy.configure(self.root, env)
        rendered = (self.root / 'wrangler.toml').read_text()
        config = tomllib.loads(rendered)
        self.assertEqual(config['vars']['NEXT_PUBLIC_SITE_NAME'], env['NEXT_PUBLIC_SITE_NAME'])
        self.assertEqual(config['d1_databases'][0]['database_id'], env['D1_DATABASE_ID'])
        for name in ('PASSWORD', 'CRON_PASSWORD', 'TMDB_API_KEY', 'UPSTASH_TOKEN', 'CUSTOM_SECRET'):
            self.assertIn(name, names)
            self.assertNotIn(name, config['vars'])
        self.assertNotIn(env['PASSWORD'], rendered)
        self.assertNotIn('private-', rendered)
        self.assertNotIn('private-', self.output.getvalue())
        self.assertIn(env['PASSWORD'], Path(env['GITHUB_ENV']).read_text())
        self.assertIn('PASSWORD\n', Path(env['GITHUB_OUTPUT']).read_text())

    def test_invalid_configuration_stops_before_writing(self):
        env = self.config_env()
        original = (self.root / 'wrangler.toml').read_text()
        env['D1_DATABASE_ID'] = 'not-a-uuid'
        with self.assertRaisesRegex(ValueError, 'database UUID'):
            deploy.configure(self.root, env)
        self.assertEqual(original, (self.root / 'wrangler.toml').read_text())
        env['VARS'] = 'NODE_OPTIONS=--require=malicious.js'
        with self.assertRaisesRegex(ValueError, 'reserved'):
            deploy.configure(self.root, env)

    def test_sql_parser_preserves_quoted_semicolons_and_comment_markers(self):
        sql = self.root / 'quoted.sql'
        sql.write_text("-- leading comment\nSELECT 'a;--b'; -- trailing comment\n")
        self.assertEqual(list(deploy.statements(sql)), ["SELECT 'a;--b';"])

    def test_remote_batch_uses_official_api_and_propagates_failures(self):
        remote = deploy.RemoteDatabase(self.config_env())
        response = io.BytesIO(json.dumps({'success': True, 'result': [{'success': True, 'results': []}]}).encode())
        with patch.object(deploy.urllib.request, 'urlopen', return_value=response) as request:
            remote.batch([('SELECT ?', ('test',)), ('SELECT 2', ())])
        payload = json.loads(request.call_args.args[0].data)
        self.assertEqual(payload, {'batch': [{'sql': 'SELECT ?', 'params': ['test']}, {'sql': 'SELECT 2', 'params': []}]})
        response = io.BytesIO(b'{"success": false, "errors": [{"message": "bad SQL"}]}')
        with patch.object(deploy.urllib.request, 'urlopen', return_value=response):
            with self.assertRaisesRegex(ValueError, 'bad SQL'):
                remote.query('INVALID SQL')


if __name__ == '__main__':
    unittest.main(verbosity=2)
