# BEGIN pve-clockrate
__PACKAGE__->register_method({
    name => 'clockrate', path => 'clockrate', method => 'POST',
    description => 'Local QEMU scheduled rate control.',
    protected => 1,
    parameters => {
        additionalProperties => 0,
        properties => {
            action => { type => 'string', enum => [qw(status inventory save start stop tick)] },
            payload => { type => 'string', optional => 1, maxLength => 48000 },
        },
    },
    returns => { type => 'object', additionalProperties => 1 },
    code => sub {
        my ($p) = @_;
        die "root only\n" unless PVE::RPCEnvironment::get()->get_user() eq 'root@pam';
        my $action = $p->{action};
        die "bad action\n" unless $action =~ /^(status|inventory|save|start|stop|tick)$/;
        my $cmd = ['/usr/local/sbin/pve-clockrate', $1];
        my $out = '';
        my $exit = PVE::Tools::run_command($cmd, input => ($p->{payload} // '{}'),
            noerr => 1, outfunc => sub { $out .= shift; });
        return { error => 'clockrate failed; see events' } if $exit && !$out;
        return $out ? JSON::decode_json($out) : {};
    },
});
# END pve-clockrate
