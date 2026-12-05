/* Adds the standalone Flow Control entry to the PVE header. */
Ext.onReady(() => {
    let attempts = 0;
    const timer = window.setInterval(() => {
        const account = Ext.getCmp('userinfo') || Ext.ComponentQuery.query('#userinfo')[0];
        if (!account?.ownerCt?.insert) {
            if (++attempts >= 120) window.clearInterval(timer);
            return;
        }
        window.clearInterval(timer);
        if (Ext.getCmp('pfc-dev-button')) return;
        account.ownerCt.insert(account.ownerCt.items.indexOf(account), {
            xtype: 'button',
            id: 'pfc-dev-button',
            text: '流控限速',
            baseCls: 'x-btn',
            ui: 'default',
            iconCls: 'fa fa-tachometer',
            margin: '0 8 0 0',
            handler() {
                if (window.Proxmox?.UserName !== 'root@pam') {
                    Ext.Msg.alert('流控限速', '请使用 root@pam 登录 PVE。');
                    return;
                }
                const existing = Ext.getCmp('pfc-dev-window');
                if (existing) { existing.toFront(); return; }
                Ext.create('Ext.window.Window', {
                    id: 'pfc-dev-window',
                    title: '流控限速 · PVE Flow Control（模拟版）',
                    width: Math.min(1260, window.innerWidth - 32),
                    height: Math.max(320, window.innerHeight - 70),
                    layout: 'fit',
                    maximizable: true,
                    modal: true,
                    items: [{
                        xtype: 'component',
                        autoEl: {
                            tag: 'iframe',
                            title: '流控限速',
                            src: '/pve2/js/pve-flow-control-dev/index.html?pve=1',
                            frameborder: '0',
                        },
                    }],
                }).show();
            },
        });
    }, 250);
});
