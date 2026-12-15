import datetime as dt
import json
import shutil
import uuid
import unittest
from pathlib import Path
from unittest.mock import patch
import rate as m
import setup

RAW='virtio=AA:BB:CC:11:22:33,bridge=vmbr0,firewall=1,tag=42'
RULE=dict(vm=100,nic='net0',mac=m.identity(RAW),days=[6],start='23:00',end='08:00',rate=3,enabled=True)
K=m.key(RULE)


class TestRate(unittest.TestCase):
    def setUp(self):
        root=Path(__file__).parent/('test-'+uuid.uuid4().hex)
        root.mkdir()
        self.addCleanup(shutil.rmtree,root)
        mocks=patch.multiple(m,ROOT=root,STATE=root/'restore',ON=root/'enabled',RULES=root/'rules',
                             inspect=self.inspect,run=self.run_cmd)
        mocks.start()
        self.addCleanup(mocks.stop)
        self.raw=RAW
        self.writes=0
        self.state={}
        self.fail=False

    def inspect(self,r):
        if m.identity(self.raw)!=r['mac']:
            raise ValueError('changed')
        return self.raw,'digest',None

    def run_cmd(self,*args):
        if args[0]=='qm':
            self.assertTrue(m.STATE.exists())
            self.assertEqual(args[-2:],('--digest','digest'))
            self.raw=args[4]
            self.writes+=1
            if self.fail:
                self.fail=False
                raise TimeoutError('lost response')
        return ''

    def apply(self,r=RULE):
        m.change(self.state,K,r)

    def test_overnight(self):
        for hour,yes in [(0,True),(7,True),(8,False),(23,False)]:
            self.assertEqual(bool(m.targets([RULE],dt.datetime(2026,12,14,hour))),yes)

    def test_overlap(self):
        with self.assertRaises(ValueError):
            m.validate([RULE,dict(RULE,days=[0],start='07:59')])
        m.validate([RULE,dict(RULE,days=[0],start='08:00',end='10:00')])

    def test_limits(self):
        for key,val in [('start','24:00'),('rate',0),('rate',float('nan')),('nic','net-1'),
                        ('rate',0.001),('days',[]),('end','23:00'),('vm',True)]:
            with self.assertRaises(ValueError):
                m.validate([dict(RULE,**{key:val})])

    def test_restore(self):
        self.apply()
        self.apply()
        self.assertEqual(self.writes,1)
        self.assertEqual(self.raw,RAW+',rate=3')
        m.stop()
        self.assertEqual(self.raw,RAW)
        self.assertFalse(m.STATE.exists())

    def test_transition(self):
        self.raw+=',rate=15'
        self.apply()
        self.apply(dict(RULE,rate=1))
        self.raw=self.raw.replace('tag=42','tag=25')
        m.stop()
        self.assertEqual(self.raw,RAW.replace('42','25')+',rate=15')

    def test_reboot(self):
        self.apply()
        m.main('guard',None)
        self.assertEqual(self.raw,RAW)
        self.assertFalse(m.ON.exists())

    def test_manual(self):
        self.apply()
        self.raw=m.replace(self.raw,'20')
        m.stop()
        self.assertEqual(m.rate(self.raw),'20')

    def test_new_mac(self):
        self.apply()
        self.raw=self.raw.replace('AA','BB')
        with self.assertRaises(ValueError):
            m.stop()
        self.assertTrue(m.STATE.exists())
        self.assertEqual(self.writes,1)

    def test_lost_reply(self):
        self.fail=True
        with self.assertRaises(TimeoutError):
            self.apply()
        m.stop()
        self.assertEqual(self.raw,RAW)

    def test_stale(self):
        self.apply()
        m.atomic(m.ON,{})
        m.os.utime(m.ON,(1,1))
        m.main('guard',None)
        self.assertFalse(m.ON.exists())
        self.assertEqual(self.raw,RAW)

    def test_corrupt(self):
        self.apply()
        m.atomic(m.ON,dict(hash='bad'))
        with self.assertRaises(ValueError):
            m.tick()
        self.assertEqual(self.raw,RAW)

    def test_default_tap(self):
        q=dict(kind='fq_codel',root=True,handle='0:')
        with patch.object(Path,'read_text',return_value='fq_codel\n'):
            with patch.object(m,'run',return_value=json.dumps([q])):
                m.verify_tc('tap100i0',None)
            for bad in [[dict(q,handle='1:')],[q,dict(kind='ingress')]]:
                with patch.object(m,'run',return_value=json.dumps(bad)):
                    with self.assertRaises(ValueError):
                        m.verify_tc('tap100i0',None)

    def test_conflicts(self):
        with patch.object(m,'run',return_value='inactive'):
            m.check_services()
        with patch.object(m,'run',return_value='active'):
            with self.assertRaises(ValueError):
                m.check_services()

    def test_tc(self):
        q=json.dumps([dict(kind='htb'),dict(kind='ingress')])
        c=json.dumps([dict(handle='1:1',options=dict(rate=3145728))])
        with patch.object(m,'run',side_effect=[q,c,'pref 50 basic police rate 25.1658Mbit drop','']):
            m.verify_tc('tap100i0',3)
        with patch.object(m,'run',side_effect=[q,c,'pref 50 basic police rate 10Mbit drop']):
            with self.assertRaises(ValueError):
                m.verify_tc('tap100i0',3)
        with patch.object(m,'run',return_value=q):
            with self.assertRaises(ValueError):
                m.verify_tc('tap100i0',None)

    def test_flat_rate(self):
        q=json.dumps([dict(kind='htb'),dict(kind='ingress')])
        c=json.dumps([dict(kind='htb',handle='1:1',rate=3145728)])
        with patch.object(m,'run',side_effect=[q,c,'pref 50 basic police rate 25165824bit drop','']):
            m.verify_tc('tap100i1',3)

    def test_reject_unknown_or_wrong_rate(self):
        q=json.dumps([dict(kind='htb'),dict(kind='ingress')])
        for fields in [{},dict(options=None),dict(rate=100),dict(rate=100,options=dict(rate=3145728))]:
            c=json.dumps([dict(handle='1:1',**fields)])
            with patch.object(m,'run',side_effect=[q,c]), self.assertRaises(ValueError):
                m.verify_tc('tap100i2',3)

    def test_guard_interrupted_write(self):
        m.atomic(m.ON,{})
        self.fail=True
        with self.assertRaises(TimeoutError):
            self.apply()
        m.main('guard',None)
        self.assertEqual(self.raw,RAW)

    def test_existing_same_rate(self):
        self.raw+=',rate=3'
        self.apply()
        self.assertFalse(m.STATE.exists())
        self.assertEqual(self.writes,0)

    def test_patch_round_trip(self):
        api,tpl=m.ROOT/'API2.pm',m.ROOT/'index.html.tpl'
        original=('package PVE::API2;\n1;\n','<script src="/pve2/js/pvemanagerlib.js?ver=1"></script>\n')
        api.write_text(original[0])
        tpl.write_text(original[1])
        with patch.multiple(setup,API=api,TPL=tpl):
            a,t=setup.patch(False)
            api.write_text(a)
            tpl.write_text(t)
            self.assertEqual(setup.patch(True),original)


if __name__=='__main__':
    unittest.main()
