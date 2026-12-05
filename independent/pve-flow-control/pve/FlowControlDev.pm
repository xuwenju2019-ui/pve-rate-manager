package PVE::API2::FlowControlDev;
use strict;
use warnings;
use IO::Socket::UNIX;
use Socket qw(SOCK_STREAM);
use HTTP::Response;
use JSON qw(decode_json);
use Encode qw(encode decode);
use PVE::Exception qw(raise_perm_exc);
use PVE::RPCEnvironment;
use PVE::Tools qw(run_command);
use base qw(PVE::RESTHandler);

sub require_root {
    my $user = PVE::RPCEnvironment->get()->get_user();
    raise_perm_exc('Only root@pam can use PVE Flow Control')
        if !defined($user) || $user ne 'root@pam';
}

sub request_state {
    my ($method, $payload) = @_;
    my $body = defined($payload) ? encode('UTF-8', $payload) : '';
    die "Flow Control configuration is too large\n" if length($body) > 262144;
    my $request = "$method /api/state HTTP/1.0\r\nHost: pfc-internal\r\nConnection: close\r\n";
    if ($method eq 'PUT') {
        $request .= "Origin: http://pfc-internal\r\nContent-Type: application/json\r\n";
        $request .= 'Content-Length: ' . length($body) . "\r\n";
    }

    my $raw = '';
    my $ok = eval {
        local $SIG{ALRM} = sub { die "Flow Control request timed out\n"; };
        alarm(40);
        my $sock = IO::Socket::UNIX->new(Type => SOCK_STREAM, Peer => '/run/pve-flow-control-dev/api.sock')
            or die "Flow Control is stopped. Click Start in the console.\n";
        $sock->autoflush(1);
        print {$sock} $request . "\r\n" . $body or die "Could not send Flow Control request\n";
        while (1) {
            my $count = sysread($sock, my $chunk, 16384);
            die "Could not read Flow Control response\n" if !defined($count);
            last if $count == 0;
            $raw .= $chunk;
            die "Flow Control response is too large\n" if length($raw) > 524288;
        }
        close($sock);
        1;
    };
    my $error = $@;
    alarm(0);
    die $error if !$ok;

    my $response = HTTP::Response->parse($raw);
    my $data = decode_json($response->content);
    die (($data->{error} // 'Flow Control request failed') . "\n") if !$response->is_success;
    return decode('UTF-8', $response->content);
}

for my $endpoint (qw(state update start)) {
    my $method = $endpoint eq 'state' ? 'GET' : 'POST';
    my $properties = $endpoint eq 'update' ? { payload => { type => 'string', maxLength => 262144 } } : {};
    __PACKAGE__->register_method({
        name => $endpoint, path => $endpoint, method => $method, protected => 1, allowtoken => 0,
        permissions => {}, description => 'Manage the standalone Flow Control simulator (root@pam only).',
        parameters => { additionalProperties => 0, properties => $properties },
        returns => { type => 'string' },
        code => sub {
            my ($param) = @_;
            require_root();
            if ($endpoint eq 'start') {
                run_command(['/usr/bin/systemctl', 'start', 'pve-flow-control-dev.service'], timeout => 10);
                return '{}';
            }
            return request_state($endpoint eq 'state' ? 'GET' : 'PUT', $param->{payload});
        },
    });
}

1;
