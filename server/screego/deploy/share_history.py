"""Private, time-limited screen share diagnostics. This store contains no media."""
import os
import sqlite3
import time
from contextlib import contextmanager
from pathlib import Path

RETENTION_SECONDS = 30 * 86400
METRICS = ('fps', 'downKbps', 'lossPercent', 'jitterMs')
SCHEMA = """
CREATE TABLE IF NOT EXISTS shares (
    id TEXT PRIMARY KEY, room TEXT NOT NULL, roomName TEXT NOT NULL,
    host TEXT NOT NULL, mode TEXT NOT NULL, startedAt REAL NOT NULL,
    expiresAt REAL NOT NULL, endedAt REAL
);
CREATE INDEX IF NOT EXISTS shares_by_start ON shares(startedAt DESC);
CREATE TABLE IF NOT EXISTS members (
    shareId TEXT NOT NULL REFERENCES shares(id) ON DELETE CASCADE,
    id TEXT NOT NULL, name TEXT NOT NULL, clientType TEXT NOT NULL, role TEXT NOT NULL,
    firstSeen REAL NOT NULL, lastSeen REAL NOT NULL, PRIMARY KEY (shareId,id)
);
CREATE TABLE IF NOT EXISTS samples (
    shareId TEXT NOT NULL REFERENCES shares(id) ON DELETE CASCADE,
    viewer TEXT NOT NULL, bucket INTEGER NOT NULL, at REAL NOT NULL,
    fps REAL, downKbps REAL, lossPercent REAL, jitterMs REAL,
    PRIMARY KEY (shareId, viewer, bucket)
);
"""


class ShareHistory:
    def __init__(self, path, clock=time.time):
        self.path = Path(path)
        self.clock = clock
        self.path.parent.mkdir(mode=0o700, parents=True, exist_ok=True)
        with self.connect() as conn:
            conn.execute('PRAGMA journal_mode = WAL')
            conn.executescript(SCHEMA)
        os.chmod(self.path, 0o600)

    @contextmanager
    def connect(self):
        conn = sqlite3.connect(self.path, timeout=2)
        conn.row_factory = sqlite3.Row
        conn.execute('PRAGMA foreign_keys = ON')
        try:
            with conn:
                yield conn
        finally:
            conn.close()

    def observe(self, lease, room_name, members):
        if not lease or lease['phase'] not in ('live', 'stopping') or lease['liveAtUnix'] is None:
            return
        at = self.clock()
        with self.connect() as conn:
            conn.execute("""
                INSERT INTO shares (id,room,roomName,host,mode,startedAt,expiresAt)
                VALUES (?,?,?,?,?,?,?)
                ON CONFLICT(id) DO UPDATE SET expiresAt=max(shares.expiresAt,excluded.expiresAt)
                WHERE shares.endedAt IS NULL
            """, (lease['shareSessionId'], lease['room'], room_name, lease['name'],
                  'sfu' if lease['sfu'] else lease['mediaMode'], lease['liveAtUnix'], lease['expiresAtUnix']))
            conn.executemany("""
                INSERT INTO members VALUES (?,?,?,?,?,?,?)
                ON CONFLICT(shareId,id) DO UPDATE SET name=excluded.name,lastSeen=max(lastSeen, excluded.lastSeen)
            """, [(lease['shareSessionId'], item['participantId'], item['name'], item['clientType'],
                   'host' if lease['participantId'] == item['participantId'] else 'member', at, at)
                  for item in members])

    def finish(self, share_id):
        with self.connect() as conn:
            conn.execute('UPDATE shares SET endedAt=MIN(expiresAt,?) WHERE id=? AND endedAt IS NULL',
                         (self.clock(), share_id))

    def sample(self, share_id, participant, sample, raw):
        at = self.clock()
        total = sample['packetsLostDelta'] + sample['packetsReceivedDelta']
        with self.connect() as conn:
            conn.execute("""
                INSERT OR IGNORE INTO samples
                SELECT ?,?,?,?,?,?,?,? WHERE EXISTS (
                    SELECT 1 FROM shares WHERE id=? AND endedAt IS NULL AND expiresAt>=?
                ) AND EXISTS (SELECT 1 FROM members WHERE shareId=? AND id=?)
            """, (share_id, participant, int(at // 5), at,
                  sample['decodedFps'] if raw.get('fpsMeasured', True) else None,
                  sample['incomingBitrateKbps'] if raw.get('bitrateMeasured', True) else None,
                  100 * sample['packetsLostDelta'] / total if total and raw.get('lossMeasured', True) else None,
                  sample['jitterMs'] if raw.get('jitterMeasured', True) else None,
                  share_id, at, share_id, participant))

    def cleanup(self):
        with self.connect() as conn:
            conn.execute('DELETE FROM shares WHERE COALESCE(endedAt,expiresAt) < ?',
                         (self.clock() - RETENTION_SECONDS,))

    def sessions(self, since, until, room, before=0):
        with self.connect() as conn:
            rows = conn.execute("""
                SELECT s.rowid AS cursor,s.*, (SELECT count(*) FROM members WHERE shareId=s.id) AS memberCount
                FROM shares s WHERE startedAt <= ? AND COALESCE(endedAt,expiresAt) >= ?
                AND (? = '' OR room=? OR instr(roomName, ?) > 0)
                AND (? = 0 OR s.rowid < ?)
                ORDER BY s.rowid DESC LIMIT 51
            """,
                (until, since, room, room, room, before, before)).fetchall()
        shares = [self.share_info(row) for row in rows[:50]]
        return {'sessions': shares, 'next': shares[-1]['cursor'] if len(rows)>50 else None}

    def share_info(self, row):
        result = dict(row)
        result['active'] = row['endedAt'] is None and row['expiresAt'] > self.clock()
        result['endedAt'] = None if result['active'] else row['endedAt'] or row['expiresAt']
        del result['expiresAt']
        return result

    def detail(self, share_id, viewer=None):
        with self.connect() as conn:
            row = conn.execute('SELECT * FROM shares WHERE id=?', (share_id,)).fetchone()
            if row is None:
                return None
            members = [dict(item) for item in conn.execute("""
                SELECT id,name,clientType,role,firstSeen,lastSeen,
                EXISTS (SELECT 1 FROM samples WHERE shareId=m.shareId AND viewer=m.id) AS hasSamples
                FROM members m WHERE shareId=? ORDER BY role,name,id
            """, (share_id,))]
            viewers = [item['id'] for item in members if item['hasSamples']]
            if viewer and viewer not in viewers:
                viewer = None
            viewer = viewer or next(iter(viewers), None)
            result = {'session':self.share_info(row), 'members':members, 'viewer':viewer, 'points':[], 'summary':{}}
            if not viewer:
                return result
            start = row['startedAt']
            end = result['session']['endedAt'] or self.clock()
            window = max(5, (end-start)/280)
            fields = ', '.join('AVG(%s) AS %s' % (metric,metric) for metric in METRICS)
            pairs = (share_id, viewer)
            result['points'] = [dict(p) for p in conn.execute(
                'SELECT AVG(at) AS at, '+fields+' FROM samples WHERE shareId=? AND viewer=?'
                ' GROUP BY CAST((at-?)/? AS INTEGER) ORDER BY at', (*pairs, start, window))]
            fields = ','.join('%s(%s) AS %s_%s' % (operation, metric, metric, operation)
                              for metric in METRICS for operation in ('MIN','MAX','AVG','COUNT'))
            totals = conn.execute('SELECT '+fields+' FROM samples WHERE shareId=? AND viewer=?', pairs).fetchone()
            result['summary'] = {metric:{operation.lower():totals[metric+'_'+operation]
                                        for operation in ('MIN','MAX','AVG','COUNT')} for metric in METRICS}
            result['pointIntervalSeconds'] = window
            return result
