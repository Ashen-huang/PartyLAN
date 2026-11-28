import contextlib, importlib.util, json, os, tempfile, time, unittest
from pathlib import Path
from unittest import mock
p=Path(__file__).with_name('partylan_netdiag.py'); spec=importlib.util.spec_from_file_location('netdiag',p); n=importlib.util.module_from_spec(spec);spec.loader.exec_module(n)
@contextlib.contextmanager
def unlocked(directory):
 directory.mkdir(parents=True,exist_ok=True);yield
class DiagnosticsTests(unittest.TestCase):
 def test_decimal_mbps_and_counter_reset(self):
  self.assertEqual(n.mbps(100,12500100,1),100);self.assertEqual(n.mbps(1000,2,5),0)
 def test_protocol_sections_remain_separate(self):
  parsed=n.parse_protocol('Tcp: OutSegs RetransSegs'+chr(10)+'Tcp: 100 3'+chr(10)+'Udp: InErrors RcvbufErrors'+chr(10)+'Udp: 5 2')
  self.assertEqual(parsed['Tcp']['RetransSegs'],3);self.assertEqual(parsed['Udp']['RcvbufErrors'],2)
 def test_cpu_steal_and_iowait(self):
  row=n.cpu_rate([0]*8,[20,0,10,50,5,0,5,10]);self.assertEqual(row,{'busyPercent':45,'stealPercent':10,'iowaitPercent':5})
 def test_ping_loss_and_latency(self):
  result=n.parse_ping('3 packets transmitted, 2 received, 33.3333% packet loss'+chr(10)+'rtt min/avg/max/mdev = 2.1/4.2/6.3/1.0 ms',3)
  self.assertEqual(result['lossPercent'],33.3333);self.assertEqual(result['rttAvgMs'],4.2)
 def test_missing_icmp_reply_does_not_invent_rtt(self):
  self.assertIsNone(n.parse_ping('100% packet loss',3)['rttAvgMs'])
 def test_active_probe_samples_are_identified(self):
  transfers=[{'epoch':100,'seconds':10}]
  self.assertTrue(n.overlaps_probe({'epoch':98,'seconds':5},transfers))
  self.assertFalse(n.overlaps_probe({'epoch':110,'seconds':5},transfers))
 def test_percentiles(self):
  self.assertEqual(n.percentile([1,2,3,4],.5),2.5);self.assertIsNone(n.percentile([],1))
 def test_unknown_or_busy_app_refuses_probe(self):
  for state in [{'webConnections':1,'roomCount':0,'voiceConnections':0,'voiceRooms':0,'healthErrors':0},{'webConnections':0,'roomCount':0,'voiceConnections':0,'voiceRooms':0,'healthErrors':1}]:
   with mock.patch.object(n,'application',return_value=state):
    with self.assertRaises(RuntimeError): n.assert_idle({})
 def test_idle_permits_probe(self):
  with mock.patch.object(n,'application',return_value=dict.fromkeys(['webConnections','roomCount','voiceConnections','voiceRooms','healthErrors'],0)):n.assert_idle({})
 def test_rotation_keeps_other_files_and_current_sample(self):
  with tempfile.TemporaryDirectory() as directory:
   cfg=dict(n.DEFAULTS,log_directory=directory,keep_days=1,max_log_mib=8);root=Path(directory)
   old=root/'metrics-2000-01-01.jsonl';old.write_text('old');os.utime(old,(1,1));foreign=root/'keep-me.txt';foreign.write_text('keep')
   with mock.patch.object(n,'log_lock',unlocked): n.record(cfg,{'kind':'marker','epoch':time.time(),'note':'low-stream-rate'})
   self.assertFalse(old.exists());self.assertEqual(foreign.read_text(),'keep');self.assertEqual(len(list(root.glob('metrics-*.jsonl'))),1)
 def test_zero_demand_is_not_reported_as_capacity_failure(self):
  with tempfile.TemporaryDirectory() as directory:
   cfg=dict(n.DEFAULTS,log_directory=directory);row={'kind':'sample','at':'now','epoch':time.time(),'rxMbps':0,'txMbps':0,'nicDeltas':{},'udp':{},'softnet':{},'tcp':{'retransSegments':0},'cpu':{'busyPercent':0,'stealPercent':0},'application':{'webConnections':0,'voiceConnections':0},'ping':[]}
   with mock.patch.object(n,'log_lock',unlocked):n.record(cfg,row)
   report=n.report(cfg,15);self.assertEqual(report['nearNominalCapSamples'],0);self.assertEqual(report['sessionLowUsageSamples'],0);self.assertIn('usage, not available capacity',report['interpretation'])
 def test_webrtc_report_drops_identity_and_tokens(self):
  with tempfile.TemporaryDirectory() as directory:
   raw={'_ts':n.datetime.datetime.now().isoformat(),'path':'p2p','user':'secret-user','room':'private-room','token':'do-not-export','upKbps':2100,'qualityLimitationReason':'bandwidth'}
   (Path(directory)/'stats_2026-11-07.jsonl').write_text(json.dumps(raw)+chr(10))
   result=n.webrtc_report(dict(n.DEFAULTS,webrtc_stats_directory=directory),15)
   self.assertEqual(result['sampleCount'],1);self.assertEqual(result['pathCounts'],{'p2p':1});self.assertNotIn('secret-user',json.dumps(result));self.assertNotIn('do-not-export',json.dumps(result))
 def test_partial_log_is_counted_not_fatal(self):
  with tempfile.TemporaryDirectory() as directory:
   root=Path(directory);(root/'metrics-2026-11-07.jsonl').write_text('{partial'+chr(10));r=n.report(dict(n.DEFAULTS,log_directory=directory),15);self.assertEqual(r['malformedLines'],1)
if __name__=='__main__':unittest.main()
