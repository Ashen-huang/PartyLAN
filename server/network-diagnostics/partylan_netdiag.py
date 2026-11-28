#!/usr/bin/env python3
'''Low-overhead host observations and bounded SSH-only throughput probes.'''
import argparse
import collections
import contextlib
import datetime
import glob
import json
import os
from pathlib import Path
import re
import select
import signal
import statistics
import subprocess
import sys
import time
import urllib.request

DEFAULTS = {'interface': 'auto', 'interval_seconds': 5, 'ping_interval_seconds': 60,
 'ping_targets': ['223.5.5.5', '119.29.29.29'], 'nominal_egress_mbps': 200,
 'log_directory': '/var/log/partylan-netdiag', 'keep_days': 7, 'max_log_mib': 128,
 'control_url': 'http://127.0.0.1:5052/api/rooms', 'voice_url': 'http://127.0.0.1:5054/health',
 'web_port': 5060}
STOP = False

def now():
 return datetime.datetime.now(datetime.timezone.utc).astimezone().isoformat(timespec='seconds')

def config(path):
 cfg = dict(DEFAULTS)
 if path and Path(path).exists(): cfg.update(json.loads(Path(path).read_text()))
 assert 2 <= float(cfg['interval_seconds']) <= 60
 assert 30 <= float(cfg['ping_interval_seconds']) <= 600
 assert 1 <= int(cfg['keep_days']) <= 30 and 8 <= int(cfg['max_log_mib']) <= 1024
 assert len(cfg['ping_targets']) <= 4
 assert all(re.fullmatch(r'[a-zA-Z0-9.:-]+', t) for t in cfg['ping_targets'])
 return cfg

def interface(cfg):
 if cfg['interface'] != 'auto': name = cfg['interface']
 else:
  routes = Path('/proc/net/route').read_text().splitlines()[1:]
  names = [x.split()[0] for x in routes if len(x.split()) > 3 and x.split()[1] == '00000000' and int(x.split()[3], 16) & 2]
  if not names: raise RuntimeError('No default-route interface; configure it explicitly')
  name = names[0]
 assert re.fullmatch(r'[a-zA-Z0-9_.:-]+', name) and name not in ['.', '..']
 assert (Path('/sys/class/net') / name).is_dir()
 return name

def parse_protocol(text):
 result = {}; lines = [x.split() for x in text.splitlines() if x.strip()]
 for header, values in zip(lines[0::2], lines[1::2]):
  if header[0] == values[0]:
   result[header[0].rstrip(':')] = {k: int(v) for k, v in zip(header[1:], values[1:])}
 return result

def cpu_ticks(text):
 return [int(v) for v in text.splitlines()[0].split()[1:9]]

def cpu_rate(before, after):
 delta = [max(0, b-a) for a, b in zip(before, after)]; total = sum(delta)
 if not total: return {'busyPercent': 0, 'stealPercent': 0, 'iowaitPercent': 0}
 return {'busyPercent': round(100*(total-delta[3]-delta[4])/total, 2),
  'stealPercent': round(100*delta[7]/total, 2), 'iowaitPercent': round(100*delta[4]/total, 2)}

def positive_delta(before, after):
 return max(0, after-before)

def mbps(before, after, seconds):
 return round(positive_delta(before, after)*8/max(seconds, .001)/1000000, 4)

def snapshot(name):
 stats = Path('/sys/class/net') / name / 'statistics'
 nic = {key: int((stats/key).read_text()) for key in ['rx_bytes', 'tx_bytes', 'rx_packets', 'tx_packets', 'rx_dropped', 'tx_dropped', 'rx_errors', 'tx_errors']}
 protocol = parse_protocol(Path('/proc/net/snmp').read_text())
 ext = parse_protocol(Path('/proc/net/netstat').read_text())
 soft = [line.split() for line in Path('/proc/net/softnet_stat').read_text().splitlines()]
 return {'mono': time.monotonic(), 'nic': nic, 'protocol': protocol, 'ext': ext, 'cpu': cpu_ticks(Path('/proc/stat').read_text()),
  'soft': {'dropped': sum(int(x[1], 16) for x in soft), 'timeSqueeze': sum(int(x[2], 16) for x in soft)}}

def connections(port):
 count = 0
 for filename in ['/proc/net/tcp', '/proc/net/tcp6']:
  try:
   for line in Path(filename).read_text().splitlines()[1:]:
    parts = line.split()
    if parts[3] == '01' and int(parts[1].rsplit(':', 1)[1], 16) == port: count += 1
  except FileNotFoundError: pass
 return count

def get_json(url):
 # Only deployment-owned loopback services; no credentials or user data are logged.
 assert url.startswith('http://127.0.0.1:')
 with urllib.request.urlopen(url, timeout=1) as response: return json.loads(response.read().decode())

def application(cfg):
 row = {'webConnections': connections(int(cfg['web_port'])), 'roomCount': None, 'voiceConnections': None, 'voiceRooms': None, 'healthErrors': 0}
 try: row['roomCount'] = int(get_json(cfg['control_url'])['count'])
 except Exception: row['healthErrors'] += 1
 try:
  voice = get_json(cfg['voice_url']); row.update({'voiceConnections': voice['connectionCount'], 'voiceRooms': voice['roomCount']})
 except Exception: row['healthErrors'] += 1
 return row

def parse_ping(text, sent):
 match = re.search(r'([0-9.]+)% packet loss', text)
 latency = re.search(r'= ([0-9.]+)/([0-9.]+)/([0-9.]+)/([0-9.]+) ms', text)
 return {'sent': sent, 'lossPercent': float(match.group(1)) if match else None,
  'rttMinMs': float(latency.group(1)) if latency else None,
  'rttAvgMs': float(latency.group(2)) if latency else None,
  'rttMaxMs': float(latency.group(3)) if latency else None}

def ping(target):
 env = dict(os.environ); env['LC_ALL'] = 'C'
 try:
  p = subprocess.run(['ping', '-n', '-c', '3', '-i', '.2', '-W', '1', '-w', '3', target],
    stdout=subprocess.PIPE, stderr=subprocess.STDOUT, env=env, timeout=4, universal_newlines=True)
  result = parse_ping(p.stdout, 3); result['exitCode'] = p.returncode
 except Exception as error: result = {'error': type(error).__name__}
 result['target'] = target; return result

@contextlib.contextmanager
def log_lock(directory):
 import fcntl
 directory.mkdir(mode=0o700, parents=True, exist_ok=True)
 with open(str(directory/'.writer.lock'), 'a') as lock:
  os.chmod(str(directory/'.writer.lock'), 0o600); fcntl.flock(lock, fcntl.LOCK_EX)
  try: yield
  finally: fcntl.flock(lock, fcntl.LOCK_UN)

def prune(directory, cfg, current):
 files = sorted(p for p in directory.glob('metrics-*.jsonl') if re.fullmatch(r'metrics-[0-9]{4}-[0-9]{2}-[0-9]{2}[.]jsonl', p.name) and not p.is_symlink())
 cutoff = time.time()-float(cfg['keep_days'])*86400
 for p in files:
  if p != current and p.stat().st_mtime < cutoff: p.unlink()
 files = [p for p in files if p.exists()]; total = sum(p.stat().st_size for p in files); cap = int(cfg['max_log_mib'])*1024*1024
 for p in files:
  if total <= cap: break
  if p != current: total -= p.stat().st_size; p.unlink()
 return current.stat().st_size < cap if current.exists() else True

def record(cfg, row):
 directory = Path(cfg['log_directory']); today = datetime.datetime.now().strftime('%Y-%m-%d')
 path = directory/('metrics-'+today+'.jsonl')
 with log_lock(directory):
  # If one day's file fills the cap, retain its newest half before appending.
  if not prune(directory, cfg, path):
   lines = collections.deque(maxlen=20000); size = 0
   with path.open() as f:
    for line in f: lines.append(line)
   keep = []; budget = int(cfg['max_log_mib'])*1024*1024//2
   for line in reversed(lines):
    size += len(line.encode())
    if size > budget: break
    keep.append(line)
   temporary = directory/'.trim-next'; temporary.write_text(''.join(reversed(keep))); os.chmod(str(temporary), 0o600); temporary.replace(path)
  with path.open('a') as f:
   os.chmod(str(path), 0o600); f.write(json.dumps(row, separators=(',', ':'))+chr(10))

def sample(cfg, name, before, after, ping_rows):
 elapsed = after['mono']-before['mono']
 def delta(section, key): return positive_delta(before['protocol'].get(section, {}).get(key, 0), after['protocol'].get(section, {}).get(key, 0))
 out = delta('Tcp', 'OutSegs'); retrans = delta('Tcp', 'RetransSegs')
 mem = {}
 for line in Path('/proc/meminfo').read_text().splitlines():
  parts = line.split(); mem[parts[0].rstrip(':')] = int(parts[1])
 return {'schema': 1, 'kind': 'sample', 'at': now(), 'epoch': time.time(), 'seconds': round(elapsed, 3), 'interface': name,
  'rxMbps': mbps(before['nic']['rx_bytes'], after['nic']['rx_bytes'], elapsed),
  'txMbps': mbps(before['nic']['tx_bytes'], after['nic']['tx_bytes'], elapsed),
  'nicDeltas': {k: positive_delta(before['nic'][k], after['nic'][k]) for k in before['nic'] if not k.endswith('_bytes')},
  'tcp': {'outSegments': out, 'retransSegments': retrans, 'retransPercentOfOut': round(retrans*100/out, 3) if out else None},
  'udp': {k: delta('Udp', k) for k in ['InDatagrams', 'OutDatagrams', 'InErrors', 'RcvbufErrors', 'SndbufErrors', 'NoPorts']},
  'softnet': {k: positive_delta(before['soft'][k], after['soft'][k]) for k in before['soft']},
  'cpu': cpu_rate(before['cpu'], after['cpu']), 'load1': os.getloadavg()[0],
  'availableMemoryMiB': round(mem.get('MemAvailable', mem.get('MemFree', 0))/1024, 1),
  'application': application(cfg), 'ping': ping_rows}

def run_monitor(cfg, once=False):
 name = interface(cfg); before = snapshot(name); next_ping = 0
 while not STOP:
  deadline = time.monotonic()+float(cfg['interval_seconds'])
  while time.monotonic() < deadline and not STOP: time.sleep(min(.5, max(0, deadline-time.monotonic())))
  if STOP: break
  after = snapshot(name); ping_rows = []
  row = sample(cfg, name, before, after, ping_rows); before = after
  if time.monotonic() >= next_ping:
   row['ping'] = [ping(t) for t in cfg['ping_targets']]; next_ping = time.monotonic()+float(cfg['ping_interval_seconds'])
  record(cfg, row)
  if once: print(json.dumps(row, indent=2)); break

def rows(cfg, minutes):
 cutoff = time.time()-minutes*60; result = []; malformed = 0
 for path in sorted(Path(cfg['log_directory']).glob('metrics-*.jsonl')):
  if path.is_symlink() or path.stat().st_mtime < cutoff: continue
  with path.open() as f:
   for line in f:
    try:
     row = json.loads(line)
     if row.get('epoch', 0) >= cutoff: result.append(row)
    except (ValueError, TypeError): malformed += 1
 return result, malformed

def percentile(values, fraction):
 if not values: return None
 data = sorted(values); index = (len(data)-1)*fraction; a = int(index); b = min(a+1, len(data)-1)
 return round(data[a]+(data[b]-data[a])*(index-a), 4)

def overlaps_probe(sample_row, transfers):
 end=sample_row['epoch']; start=end-sample_row.get('seconds',5)
 return any(start <= x['epoch']+2 and end >= x['epoch']-x.get('seconds',0)-2 for x in transfers)

def report(cfg, minutes):
 data, malformed = rows(cfg, minutes); samples = [x for x in data if x.get('kind') == 'sample']; transfers = [x for x in data if x.get('kind') == 'ssh_transfer']
 result = {'generatedAt': now(), 'requestedMinutes': minutes, 'samples': len(samples), 'nominalEgressMbps': cfg['nominal_egress_mbps'], 'malformedLines': malformed,
  'interpretation': 'Interface rates measure usage, not available capacity. Low usage alone does not prove throttling. TCP retransmissions are host-wide and do not measure WebRTC UDP loss. ICMP probes can be deprioritized. SSH probes include the client route, encryption and client/server CPU.',
  'recentMarkers': [x for x in data if x.get('kind') == 'marker'][-10:], 'sshTransfers': transfers[-20:]}
 if samples:
  result.update({'firstSample': samples[0]['at'], 'lastSample': samples[-1]['at'], 'lastSampleAgeSeconds': round(time.time()-samples[-1]['epoch'], 1),
   'rxMbps': {k: percentile([x['rxMbps'] for x in samples], q) for k, q in [('p50', .5), ('p95', .95), ('max', 1)]},
   'txMbps': {k: percentile([x['txMbps'] for x in samples], q) for k, q in [('p50', .5), ('p95', .95), ('max', 1)]},
   'nearNominalCapSamples': sum(x['txMbps'] >= float(cfg['nominal_egress_mbps'])*.9 for x in samples),
   'nicErrorOrDropEvents': sum(sum(x['nicDeltas'].get(k, 0) for k in ['rx_dropped', 'tx_dropped', 'rx_errors', 'tx_errors']) > 0 for x in samples),
   'udpReceiveBufferErrors': sum(x['udp'].get('RcvbufErrors', 0) for x in samples), 'udpSendBufferErrors': sum(x['udp'].get('SndbufErrors', 0) for x in samples),
   'softnetDropped': sum(x['softnet'].get('dropped', 0) for x in samples),
   'tcpRetransSegments': sum(x['tcp']['retransSegments'] for x in samples),
   'cpuBusyMaxPercent': max(x['cpu']['busyPercent'] for x in samples), 'cpuStealMaxPercent': max(x['cpu']['stealPercent'] for x in samples),
   'sessionLowUsageSamples': sum(bool(1 <= x['txMbps'] <= 5 and (x['application']['webConnections'] or x['application'].get('voiceConnections'))) for x in samples),
   'pingSamples': [dict(p, at=x['at']) for x in samples for p in x.get('ping', [])][-60:]})
 if samples:
  outside=[x for x in samples if not overlaps_probe(x,transfers)]
  total_out=sum(x['tcp'].get('outSegments',0) for x in samples)
  total_retrans=sum(x['tcp']['retransSegments'] for x in samples)
  result['tcpOutSegmentsTotal']=total_out
  result['tcpRetransPercentOfOut']=round(total_retrans*100/total_out,3) if total_out else None
  result['probeOverlappingSamples']=len(samples)-len(outside)
  result['outsideActiveProbes']={'samples':len(outside),'tcpRetransSegments':sum(x['tcp']['retransSegments'] for x in outside),
   'nicDropOrErrorSamples':sum(sum(x['nicDeltas'].get(k,0) for k in ['rx_dropped','tx_dropped','rx_errors','tx_errors'])>0 for x in outside),
   'nearNominalCapSamples':sum(x['txMbps']>=float(cfg['nominal_egress_mbps'])*.9 for x in outside)}
 return result

def webrtc_report(cfg, minutes):
 cutoff=time.time()-minutes*60; selected=[]; truncated=0
 directory=Path(cfg.get('webrtc_stats_directory','/root/screego/stats'))
 keys=['event','path','transport','localCandidateType','remoteCandidateType','qualityLimitationReason','adaptiveLevel','adaptiveDecision','adaptiveTransitionReason','upKbps','downKbps','incomingBitrateKbps','availableOutgoingBitrate','targetBitrate','rttMs','jitterMs','lossPercent','capturedFps','encodedFps','sentFps']
 files=sorted(directory.glob('stats_*.jsonl'))[-3:]
 for path in files:
  if path.is_symlink() or path.stat().st_mtime < cutoff: continue
  with path.open('rb') as f:
   size=path.stat().st_size; start=max(0,size-8*1024*1024); f.seek(start)
   if start: f.readline(); truncated+=1
   for line in f:
    try:
     raw=json.loads(line.decode()); stamp=str(raw.get('_ts',''))
     fmt='%Y-%m-%dT%H:%M:%S.%f' if '.' in stamp else '%Y-%m-%dT%H:%M:%S'
     epoch=time.mktime(datetime.datetime.strptime(stamp,fmt).timetuple())
     if epoch < cutoff: continue
     row={k:raw[k] for k in keys if k in raw}; row['at']=stamp; selected.append(row)
    except (ValueError,TypeError,UnicodeDecodeError): continue
 reasons=collections.Counter(str(x['qualityLimitationReason']) for x in selected if x.get('qualityLimitationReason'))
 paths=collections.Counter(str(x['path']) for x in selected if x.get('path'))
 return {'generatedAt':now(),'requestedMinutes':minutes,'sampleCount':len(selected),'pathCounts':dict(paths),'qualityLimitationReasons':dict(reasons),'boundedTailReads':truncated,'recentSamples':selected[-40:],
  'interpretation':'Correlate these browser WebRTC paths, available bitrate, loss, RTT and adaptation with host samples at the same time. P2P media bypasses this server. Lower content activity can also reduce encoded bitrate. No user, peer, room, address or authentication fields are exported.'}

def assert_idle(cfg):
 app = application(cfg)
 if app['healthErrors'] or app['webConnections'] or app['roomCount'] or app['voiceConnections'] or app['voiceRooms']:
  raise RuntimeError('Active or unavailable PartyLAN service; idle-only throughput probe refused')

def transfer(cfg, args):
 import fcntl
 if not args.allow_busy: assert_idle(cfg)
 directory = Path('/run/partylan-netdiag'); directory.mkdir(mode=0o700, exist_ok=True)
 with (directory/'transfer.lock').open('a') as lock:
  fcntl.flock(lock, fcntl.LOCK_EX | fcntl.LOCK_NB)
  cap = args.max_mib*1024*1024; total = 0; started = time.monotonic(); payload = os.urandom(65536)
  if args.direction == 'receive': os.write(sys.stdout.fileno(), b'READY'+bytes([10]))
  while total < cap and time.monotonic()-started < args.seconds:
   remaining = max(.001, args.seconds-(time.monotonic()-started))
   if args.direction == 'send':
    if not select.select([], [sys.stdout.fileno()], [], min(.5, remaining))[1]: continue
    try: total += os.write(sys.stdout.fileno(), payload[:min(len(payload), cap-total)])
    except BrokenPipeError: break
   else:
    if not select.select([sys.stdin.fileno()], [], [], min(.5, remaining))[0]: continue
    block = os.read(sys.stdin.fileno(), min(65536, cap-total))
    if not block: break
    total += len(block)
  elapsed = time.monotonic()-started
  result = {'schema': 1, 'kind': 'ssh_transfer', 'at': now(), 'epoch': time.time(),
   'direction': 'server_tx' if args.direction == 'send' else 'server_rx', 'bytes': total,
   'seconds': round(elapsed, 4), 'mbps': round(total*8/max(elapsed, .001)/1000000, 3),
   'maxMiB': args.max_mib, 'configuredSeconds': args.seconds, 'transport': 'SSH without compression; includes CPU and route limits'}
  record(cfg, result); print(json.dumps(result), file=sys.stderr, flush=True)

def main():
 p = argparse.ArgumentParser(description=__doc__); p.add_argument('--config', default='/etc/partylan-netdiag/config.json')
 sub = p.add_subparsers(dest='command')
 sub.add_parser('monitor'); sub.add_parser('sample'); sub.add_parser('status')
 q = sub.add_parser('report'); q.add_argument('--minutes', type=float, default=15)
 q = sub.add_parser('webrtc'); q.add_argument('--minutes', type=float, default=15)
 q = sub.add_parser('mark'); q.add_argument('note', help='Short non-sensitive description of the observed problem')
 q = sub.add_parser('transfer'); q.add_argument('direction', choices=['send', 'receive']); q.add_argument('--seconds', type=float, default=10); q.add_argument('--max-mib', type=int, default=64); q.add_argument('--allow-busy', action='store_true')
 args = p.parse_args(); cfg = config(args.config)
 if args.command in ['monitor', 'sample']: run_monitor(cfg, args.command == 'sample')
 elif args.command == 'status':
  result = report(cfg, 15); result['applicationNow'] = application(cfg); print(json.dumps(result, indent=2))
 elif args.command == 'report':
  assert 0 < args.minutes <= 43200; print(json.dumps(report(cfg, args.minutes), indent=2))
 elif args.command == 'webrtc':
  assert 0 < args.minutes <= 43200; print(json.dumps(webrtc_report(cfg, args.minutes), indent=2))
 elif args.command == 'mark':
  assert 0 < len(args.note) <= 240; row = {'schema': 1, 'kind': 'marker', 'at': now(), 'epoch': time.time(), 'note': args.note}; record(cfg, row); print(json.dumps(row))
 elif args.command == 'transfer':
  assert 1 <= args.seconds <= 30 and 1 <= args.max_mib <= 256; transfer(cfg, args)
 else: p.print_help(); return 2
 return 0

def stop(signum, frame):
 global STOP
 STOP = True

if __name__ == '__main__':
 signal.signal(signal.SIGTERM, stop); signal.signal(signal.SIGINT, stop)
 try: sys.exit(main())
 except (AssertionError, RuntimeError, BlockingIOError) as error:
  print('netdiag: '+str(error), file=sys.stderr); sys.exit(1)
