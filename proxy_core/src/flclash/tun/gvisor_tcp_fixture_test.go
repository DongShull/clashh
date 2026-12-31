package tun

import (
	"context"
	"io"
	"testing"
	"time"

	"github.com/metacubex/gvisor/pkg/tcpip"
	"github.com/metacubex/gvisor/pkg/tcpip/adapters/gonet"
	"github.com/metacubex/gvisor/pkg/tcpip/header"
	"github.com/metacubex/gvisor/pkg/tcpip/link/channel"
	"github.com/metacubex/gvisor/pkg/tcpip/network/ipv4"
	"github.com/metacubex/gvisor/pkg/tcpip/network/ipv6"
	vstack "github.com/metacubex/gvisor/pkg/tcpip/stack"
	"github.com/metacubex/gvisor/pkg/tcpip/transport/tcp"
)

// In-memory, raw IP packets exercise the same linked gVisor TCP transport
// without connecting to any real endpoint. This does not model Huawei FD APIs.
func TestGVisorRawIPv4TCPEcho(t *testing.T) {
	testRawTCPEcho(t, false)
}

func TestGVisorRawIPv6TCPEcho(t *testing.T) {
	testRawTCPEcho(t, true)
}

func testRawTCPEcho(t *testing.T, v6 bool) {
	protocol, factory, subnet, prefixLen := ipv4.ProtocolNumber, ipv4.NewProtocol, header.IPv4EmptySubnet, 24
	if v6 {
		protocol, factory, subnet, prefixLen = ipv6.ProtocolNumber, ipv6.NewProtocol, header.IPv6EmptySubnet, 64
	}
	ctx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
	defer cancel()
	const nic = tcpip.NICID(1)
	makeEndpoint := func(last byte) (*vstack.Stack, *channel.Endpoint, tcpip.Address) {
		s := vstack.New(vstack.Options{
			NetworkProtocols:   []vstack.NetworkProtocolFactory{factory},
			TransportProtocols: []vstack.TransportProtocolFactory{tcp.NewProtocol},
		})
		ep := channel.New(32, 1400, "")
		if err := s.CreateNIC(nic, ep); err != nil {
			t.Fatal(err)
		}
		address := tcpip.AddrFrom4([4]byte{192, 0, 2, last})
		if v6 {
			address = tcpip.AddrFrom16([16]byte{0xfd, 0xfe, 15: last})
		}
		if err := s.AddProtocolAddress(nic, tcpip.ProtocolAddress{
			Protocol: protocol, AddressWithPrefix: tcpip.AddressWithPrefix{Address: address, PrefixLen: prefixLen},
		}, vstack.AddressProperties{}); err != nil {
			t.Fatal(err)
		}
		s.SetRouteTable([]tcpip.Route{{Destination: subnet, NIC: nic}})
		return s, ep, address
	}
	client, clientEP, _ := makeEndpoint(1)
	server, serverEP, serverAddress := makeEndpoint(2)
	defer client.Close()
	defer server.Close()

	wire := func(from, to *channel.Endpoint) {
		for {
			raw := from.ReadContext(ctx)
			if raw == nil {
				return
			}
			packet := vstack.NewPacketBuffer(vstack.PacketBufferOptions{Payload: raw.ToBuffer()})
			to.InjectInbound(protocol, packet)
			packet.DecRef()
			raw.DecRef()
		}
	}
	go wire(clientEP, serverEP)
	go wire(serverEP, clientEP)

	const payload = "ClashH synthetic TUN TCP echo"
	target := tcpip.FullAddress{NIC: nic, Addr: serverAddress, Port: 8080}
	listener, err := gonet.ListenTCP(server, target, protocol)
	if err != nil {
		t.Fatal(err)
	}
	defer listener.Close()
	serverResult := make(chan error, 1)
	go func() {
		conn, err := listener.Accept()
		if err == nil {
			defer conn.Close()
			_ = conn.SetDeadline(time.Now().Add(4 * time.Second))
			_, err = io.CopyN(conn, conn, int64(len(payload)))
		}
		serverResult <- err
	}()
	conn, err := gonet.DialContextTCP(ctx, client, target, protocol)
	if err != nil {
		t.Fatal(err)
	}
	defer conn.Close()
	_ = conn.SetDeadline(time.Now().Add(4 * time.Second))
	if _, err := io.WriteString(conn, payload); err != nil {
		t.Fatal(err)
	}
	reply := make([]byte, len(payload))
	if _, err := io.ReadFull(conn, reply); err != nil {
		t.Fatal(err)
	}
	if string(reply) != payload {
		t.Fatalf("echo = %q", reply)
	}
	if err := <-serverResult; err != nil {
		t.Fatal(err)
	}
}
