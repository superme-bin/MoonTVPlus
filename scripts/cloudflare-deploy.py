#!/usr/bin/env python3
"""Cloudflare CI configuration and checked D1 migrations (Python 3.11+, stdlib only)."""

import argparse
import hashlib
import json
import os
from pathlib import Path
import re
import sqlite3
import sys
import tomllib
import urllib.error
import urllib.request
import uuid

ROOT = Path(__file__).resolve().parent.parent
LEDGER = '_moontv_cloudflare_migrations'
VARIABLES = '''NEXT_PUBLIC_STORAGE_TYPE NEXT_PUBLIC_SITE_NAME NEXT_PUBLIC_SEARCH_MAX_PAGE
NEXT_PUBLIC_DOUBAN_PROXY_TYPE NEXT_PUBLIC_DOUBAN_PROXY NEXT_PUBLIC_DOUBAN_IMAGE_PROXY_TYPE
NEXT_PUBLIC_DOUBAN_IMAGE_PROXY NEXT_PUBLIC_DISABLE_YELLOW_FILTER NEXT_PUBLIC_FLUID_SEARCH
NEXT_PUBLIC_PROXY_M3U8_TOKEN NEXT_PUBLIC_DANMAKU_CACHE_EXPIRE_MINUTES NEXT_PUBLIC_VOICE_CHAT_STRATEGY
NEXT_PUBLIC_ENABLE_OFFLINE_DOWNLOAD NEXT_PUBLIC_ENABLE_SOURCE_SEARCH USERNAME PASSWORD
UPSTASH_URL UPSTASH_TOKEN TMDB_API_KEY TMDB_PROXY TMDB_REVERSE_PROXY DANMAKU_API_BASE
DANMAKU_API_TOKEN ANNOUNCEMENT CRON_PASSWORD SITE_BASE REDIS_URL KVROCKS_URL INIT_CONFIG
CONFIG_SUBSCRIPTION_URL ENABLE_TVBOX_SUBSCRIBE TVBOX_SUBSCRIBE_TOKEN WATCH_ROOM_ENABLED
WATCH_ROOM_EXTERNAL_SERVER_AUTH WATCH_ROOM_EXTERNAL_SERVER_URL WATCH_ROOM_SERVER_TYPE'''.split()
PUBLIC_SERVER_VARS = {'USERNAME', 'ANNOUNCEMENT', 'SITE_BASE', 'ENABLE_TVBOX_SUBSCRIBE',
                      'WATCH_ROOM_ENABLED', 'WATCH_ROOM_SERVER_TYPE'}
FIXED = {'NODE_ENV': 'production', 'BUILD_TARGET': 'cloudflare', 'CRON_WAIT_FOR_COMPLETION': 'true'}
IDENTIFIER = re.compile(r'[A-Za-z_][A-Za-z0-9_]*\Z')
ADD_COLUMN = re.compile(r'^ALTER\s+TABLE\s+(\w+)\s+ADD\s+COLUMN\s+(\w+)\b', re.I)


def require(value, message):
    if not value:
        raise ValueError(message)


def is_secret(key):
    if re.search(r'(TOKEN|PASSWORD|SECRET|AUTH|API_KEY)', key):
        return True
    return key not in FIXED and key not in PUBLIC_SERVER_VARS and not key.startswith('NEXT_PUBLIC_')


def github_write(path, key, value):
    if not path:
        return
    delimiter = 'MOONTV_' + uuid.uuid4().hex
    with open(path, 'a', encoding='utf-8') as file:
        file.write(f'{key}<<{delimiter}\n{value}\n{delimiter}\n')


def configure(root=ROOT, environ=None):
    env = dict(os.environ if environ is None else environ)
    values = {key: env[key] for key in VARIABLES if env.get(key)}
    # Custom variables keep the existing KEY=VALUE format; values never become shell code.
    for number, line in enumerate(env.get('VARS', '').splitlines(), 1):
        line = line.strip()
        if not line or line.startswith('#'):
            continue
        require('=' in line, f'VARS line {number}: expected KEY=VALUE')
        key, value = (part.strip() for part in line.split('=', 1))
        require(IDENTIFIER.fullmatch(key), f'VARS line {number}: invalid environment variable name')
        require(key not in {'PATH', 'HOME', 'SHELL', 'NODE_OPTIONS', 'PYTHONPATH', 'PYTHONHOME',
                            'LD_PRELOAD', 'LD_LIBRARY_PATH', 'D1_DATABASE_ID', 'VARS'}
                and not key.startswith(('GITHUB_', 'RUNNER_', 'CLOUDFLARE_')),
                f'VARS line {number}: reserved environment variable name')
        if len(value) >= 2 and value[0] == value[-1] == '"':
            value = value[1:-1]
        require(key not in FIXED or value == FIXED[key], f'VARS cannot override {key}')
        values[key] = value
    values.update(FIXED)
    require(re.fullmatch(r'[a-fA-F0-9]{32}', env.get('CLOUDFLARE_ACCOUNT_ID', '')),
            'CLOUDFLARE_ACCOUNT_ID must be a 32-character hexadecimal Account ID')
    require(env.get('CLOUDFLARE_API_TOKEN'), 'CLOUDFLARE_API_TOKEN is required')
    require(values.get('USERNAME') and '\n' not in values['USERNAME'], 'USERNAME is required')
    require(len(values.get('PASSWORD', '')) >= 16, 'PASSWORD must contain at least 16 characters')
    require(re.fullmatch(r'[A-Za-z0-9_-]{24,}', values.get('CRON_PASSWORD', '')),
            'CRON_PASSWORD must contain at least 24 URL-safe letters, numbers, _ or -')
    storage = values.get('NEXT_PUBLIC_STORAGE_TYPE')
    require(storage in {'d1', 'upstash', 'localstorage', 'turso'},
            'NEXT_PUBLIC_STORAGE_TYPE must be d1, upstash, localstorage or turso')
    if storage == 'd1':
        require(re.fullmatch(r'[a-fA-F0-9]{8}(?:-[a-fA-F0-9]{4}){3}-[a-fA-F0-9]{12}',
                            env.get('D1_DATABASE_ID', '')), 'D1_DATABASE_ID must be a database UUID')
    if storage == 'upstash':
        require(values.get('UPSTASH_URL', '').startswith('https://') and values.get('UPSTASH_TOKEN'),
                'Upstash requires an HTTPS REST UPSTASH_URL and a writable UPSTASH_TOKEN')
    if storage == 'turso':
        require(values.get('TURSO_URL') and values.get('TURSO_TOKEN'),
                'Turso requires TURSO_URL and TURSO_TOKEN in VARS')

    path = root / 'wrangler.toml'
    source = path.read_text(encoding='utf-8')
    config = tomllib.loads(source)
    match = re.search(r'(?m)^\[vars\]\s*$', source)
    require(match and not re.search(r'(?m)^\[', source[match.end():]), '[vars] must be the last TOML section')
    prefix = source[:match.start()]
    d1_block = re.compile(r'(?ms)^\[\[d1_databases\]\]\s*\n.*?(?=^\[|\Z)')
    if storage == 'd1':
        require(len(config.get('d1_databases', [])) == 1 and
                config['d1_databases'][0].get('binding') == 'DB', 'Expected one D1 binding named DB')
        prefix = d1_block.sub(lambda m: re.sub(r'(?m)^database_id\s*=.*$',
                            'database_id = ' + json.dumps(env['D1_DATABASE_ID']), m.group()), prefix)
    else:
        prefix = d1_block.sub('', prefix)
    all_vars = dict(config.get('vars', {}))
    all_vars.update(values)
    secret_names = sorted(key for key in all_vars if is_secret(key))
    public_vars = {key: value for key, value in all_vars.items() if key not in secret_names}
    rendered = prefix + '[vars]\n' + ''.join(
        f'{json.dumps(key)} = {json.dumps(str(value), ensure_ascii=True)}\n'
        for key, value in sorted(public_vars.items()))
    tomllib.loads(rendered)  # Reject malformed generated configuration before writing anything.
    path.write_text(rendered, encoding='utf-8')
    for key, value in all_vars.items():
        if key in secret_names and env.get('GITHUB_ACTIONS') == 'true':
            masked = str(value).replace('%', '%25').replace('\r', '%0D').replace('\n', '%0A')
            print('::add-mask::' + masked)
        github_write(env.get('GITHUB_ENV'), key, str(value))
    github_write(env.get('GITHUB_OUTPUT'), 'secret_names', '\n'.join(secret_names))
    print(f'Validated Cloudflare configuration: {storage}; {len(secret_names)} encrypted runtime secrets.')
    return secret_names


class LocalDatabase:
    """In-memory SQLite backend for migration planning and regression checks."""
    def __init__(self):
        self.connection = sqlite3.connect(':memory:')
        self.connection.row_factory = sqlite3.Row
        self.connection.execute('PRAGMA foreign_keys = ON')

    def query(self, sql, params=()):
        with self.connection:
            return [dict(row) for row in self.connection.execute(sql, params)]

    def batch(self, queries):
        self.connection.execute('BEGIN')
        try:
            for sql, params in queries:
                self.connection.execute(sql, params)
            self.connection.commit()
        except Exception:
            self.connection.rollback()
            raise


class RemoteDatabase:
    """Official administrative API; each batch is one atomic D1 transaction."""
    def __init__(self, env):
        account, database = env.get('CLOUDFLARE_ACCOUNT_ID', ''), env.get('D1_DATABASE_ID', '')
        require(re.fullmatch(r'[a-fA-F0-9]{32}', account), 'Invalid CLOUDFLARE_ACCOUNT_ID')
        require(re.fullmatch(r'[a-fA-F0-9-]{36}', database), 'Invalid D1_DATABASE_ID')
        require(env.get('CLOUDFLARE_API_TOKEN'), 'CLOUDFLARE_API_TOKEN is required')
        self.url = f'https://api.cloudflare.com/client/v4/accounts/{account}/d1/database/{database}/query'
        self.token = env['CLOUDFLARE_API_TOKEN']

    def request(self, payload):
        request = urllib.request.Request(self.url, json.dumps(payload).encode(),
                  {'Authorization': 'Bearer ' + self.token, 'Content-Type': 'application/json'}, method='POST')
        try:
            with urllib.request.urlopen(request, timeout=60) as response:
                data = json.load(response)
        except urllib.error.HTTPError as error:
            # Never print request headers or environment values.
            raise RuntimeError(f'D1 API HTTP {error.code}; migration stopped. Check the D1 ledger before rerunning.') from None
        except (urllib.error.URLError, TimeoutError):
            raise RuntimeError('D1 API connection failed; outcome may be unknown. Check the D1 ledger before rerunning.') from None
        require(data.get('success') and isinstance(data.get('result'), list),
                'D1 API rejected the query: ' + json.dumps(data.get('errors', [])))
        require(all(result.get('success') for result in data['result']), 'D1 statement failed')
        return data['result']

    def query(self, sql, params=()):
        return self.request({'sql': sql, 'params': list(params)})[0].get('results', [])

    def batch(self, queries):
        self.request({'batch': [{'sql': sql, 'params': list(params)} for sql, params in queries]})


def statements(path):
    # sqlite3.complete_statement handles semicolons inside quoted SQL strings.
    content = path.read_text(encoding='utf-8')
    pending = ''
    for char in content:
        pending += char
        if char == ';' and sqlite3.complete_statement(pending):
            sql = re.sub(r'(?m)^\s*--[^\n]*$', '', pending).strip()
            if sql:
                yield sql
            pending = ''
    require(not re.sub(r'(?m)^\s*--[^\n]*$', '', pending).strip(),
            f'{path.name}: incomplete SQL statement')


def columns(database, table):
    require(IDENTIFIER.fullmatch(table), 'Invalid SQL table identifier')
    return {row['name']: row for row in database.query(f'PRAGMA table_info("{table}")')}


def prepare_migration(database, path):
    queries = []
    skip_legacy_sort_backfill = False
    for sql in statements(path):
        match = ADD_COLUMN.match(sql)
        if match:
            table, column = match.groups()
            if column in columns(database, table):
                # 012 backfill must not overwrite an existing user's custom sort order.
                if path.name == '012_music_v2_history_sort_order.sql':
                    skip_legacy_sort_backfill = True
                continue
        if skip_legacy_sort_backfill and re.match(r'^UPDATE\s+music_v2_history\b', sql, re.I):
            continue
        queries.append((sql, ()))
    return queries


def migration_files(root=ROOT):
    files = sorted((root / 'migrations').glob('*.sql'))
    require(files, 'No D1 migration files found')
    return files


def verify_schema(database, files):
    reference = LocalDatabase()
    try:
        for path in files:
            reference.batch(prepare_migration(reference, path))
        expected = reference.query("SELECT name FROM sqlite_master WHERE type='table' AND name NOT LIKE 'sqlite_%'")
        for row in expected:
            table = row['name']
            actual_columns = columns(database, table)
            for name, column in columns(reference, table).items():
                require(name in actual_columns, f'D1 schema verification failed: missing {table}.{name}')
                require(actual_columns[name]['type'].upper() == column['type'].upper(),
                        f'D1 schema verification failed: unexpected type for {table}.{name}')
        expected_indexes = {row['name'] for row in reference.query(
            "SELECT name FROM sqlite_master WHERE type='index' AND name NOT LIKE 'sqlite_%'")}
        actual_indexes = {row['name'] for row in database.query("SELECT name FROM sqlite_master WHERE type='index'")}
        require(expected_indexes <= actual_indexes, 'D1 schema verification failed: missing indexes')
        require(not database.query('PRAGMA foreign_key_check'), 'D1 schema verification failed: foreign key violations')
        print(f'D1 schema verified: {len(expected)} application tables, required columns and indexes.')
    finally:
        reference.connection.close()


def migrate(database, files):
    database.query(f'CREATE TABLE IF NOT EXISTS {LEDGER} '
                   '(filename TEXT PRIMARY KEY, sha256 TEXT NOT NULL, applied_at TEXT NOT NULL)')
    applied = {row['filename']: row['sha256'] for row in database.query(f'SELECT filename, sha256 FROM {LEDGER}')}
    for path in files:
        checksum = hashlib.sha256(path.read_bytes()).hexdigest()
        if path.name in applied:
            require(applied[path.name] == checksum, f'Applied migration changed: {path.name}; review before proceeding')
            print(f'Already applied: {path.name}')
            continue
        queries = prepare_migration(database, path)
        queries.append((f'INSERT INTO {LEDGER} (filename, sha256, applied_at) VALUES (?, ?, CURRENT_TIMESTAMP)',
                        (path.name, checksum)))
        try:
            database.batch(queries)
        except Exception as error:
            raise RuntimeError(f'Migration failed: {path.name}: {error}') from None
        print(f'Applied: {path.name}')
    verify_schema(database, files)


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('command', choices=['configure', 'migrate', 'verify'])
    args = parser.parse_args()
    if args.command == 'configure':
        configure()
    elif os.environ.get('NEXT_PUBLIC_STORAGE_TYPE') == 'd1':
        database = RemoteDatabase(os.environ)
        if args.command == 'migrate':
            migrate(database, migration_files())
        else:
            verify_schema(database, migration_files())
    else:
        print('D1 operation skipped: storage type is not d1.')


if __name__ == '__main__':
    try:
        main()
    except Exception as error:
        print(f'Cloudflare deployment check failed: {error}', file=sys.stderr)
        sys.exit(1)
