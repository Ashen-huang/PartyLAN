#!/usr/bin/env python3
'''Run bounded, idle-only bidirectional throughput checks over existing SSH.'''
import argparse, datetime, getpass, json, os, socket, sys, time
from pathlib import Path

def main():
 p=argparse.ArgumentParser(description=__doc__)
 p.add_argument('--host',default='8.134.126.54'); p.add_argument('--port',type=int,default=22); p.add_argument('--user',default='root')
 p.add_argument('--seconds',type=int,default=8); p.add_argument('--max-mib',type=int,default=32); p.add_argument('--rounds',type=int,default=3)
 p.add_argument('--output',default='partylan-link-test.json'); p.add_argument('--dependency-dir'); p.add_argument('--allow-busy',action='store_true')
 a=p.parse_args(); assert 1<=a.seconds<=30 and 1<=a.max_mib<=256 and 1<=a.rounds<=5
 if a.dependency_dir: sys.path.insert(0,a.dependency_dir)
 import paramiko
 password=os.environ.get('PARTYLAN_SSH_PASSWORD') or getpass.getpass('SSH password: ')
 ssh=paramiko.SSHClient(); ssh.load_system_host_keys(); ssh.set_missing_host_key_policy(paramiko.AutoAddPolicy())
 ssh.connect(a.host,port=a.port,username=a.user,password=password,timeout=20,banner_timeout=20,compress=False)
 results=[]
 try:
  for round_number in range(1,a.rounds+1):
   for direction in ['send','receive']:
    command='/usr/local/bin/partylan-netdiag transfer '+direction+' --seconds '+str(a.seconds)+' --max-mib '+str(a.max_mib)
    if a.allow_busy: command+=' --allow-busy'
    _,stdout,stderr=ssh.exec_command(command,timeout=a.seconds+15); channel=stdout.channel; channel.settimeout(1)
    started=time.monotonic(); total=0; first=None; last=None; maxbytes=a.max_mib*1024*1024; deadline=started+a.seconds+10
    if direction=='receive':
     ready=stdout.readline()
     if ready.strip()!='READY': raise RuntimeError('Probe refused: '+stderr.read().decode())
     started=time.monotonic(); deadline=started+a.seconds+5; payload=os.urandom(65536)
     while total<maxbytes and time.monotonic()<deadline and not channel.exit_status_ready():
      try:
       sent=channel.send(payload[:min(len(payload),maxbytes-total)])
       if not sent: break
       if first is None: first=time.monotonic()
       total+=sent; last=time.monotonic()
      except socket.timeout: continue
      except (OSError,EOFError): break
     channel.shutdown_write()
    while time.monotonic()<deadline:
     if channel.recv_ready():
      block=channel.recv(65536)
      if direction=='send':
       if first is None: first=time.monotonic()
       total+=len(block); last=time.monotonic()
     elif channel.exit_status_ready(): break
     else: time.sleep(.002)
    if not channel.exit_status_ready(): channel.close(); raise RuntimeError('Throughput probe timed out')
    while channel.recv_ready():
     block=channel.recv(65536)
     if direction=='send': total+=len(block);last=time.monotonic()
    status=channel.recv_exit_status(); diagnostic=stderr.read().decode()
    if status: raise RuntimeError('Probe failed: '+diagnostic)
    lines=[line for line in diagnostic.splitlines() if line.startswith('{')]; assert len(lines)==1,diagnostic
    measured=json.loads(lines[0]); assert measured['bytes']>0 and measured['bytes']<=maxbytes
    if direction=='send': assert measured['bytes']==total,'Incomplete server-to-client transfer'
    measured.update({'round':round_number,'clientBytes':total,'clientElapsedSeconds':round(time.monotonic()-started,4),'clientObservedMbps':round(total*8/max(time.monotonic()-started,.001)/1000000,3)})
    results.append(measured); print('Round '+str(round_number)+' '+measured['direction']+': '+str(measured['mbps'])+' Mbps (server measurement)',flush=True)
    time.sleep(.5)
 finally: ssh.close()
 output={'host':a.host,'at':datetime.datetime.now().astimezone().isoformat(),'compression':False,'results':results,
  'caveat':'A measurement of this SSH/client/ISP route including encryption and CPU, not a guarantee of cloud-wide capacity or sustained stability. Probes intentionally use bandwidth; do not run during sharing unless explicitly requested.'}
 Path(a.output).write_text(json.dumps(output,indent=2),encoding='utf-8'); print('Saved '+a.output)
 return 0
if __name__=='__main__': sys.exit(main())
