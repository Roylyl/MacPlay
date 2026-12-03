use std::io::{self, ErrorKind};
use std::net::{IpAddr, Ipv6Addr, SocketAddr, SocketAddrV6};

/// Resolve a numeric address, allowing a BSD interface name in an IPv6 scope.
pub fn scoped_address(host: &str, port: u16) -> io::Result<SocketAddr> {
    let invalid = || io::Error::new(ErrorKind::InvalidInput, "invalid numeric address or scope");
    let host = host.strip_prefix('[').and_then(|s| s.strip_suffix(']')).unwrap_or(host);
    if let Some((address, zone)) = host.split_once('%') {
        let address = address.parse::<Ipv6Addr>().map_err(|_| invalid())?;
        let scope = match zone.parse::<u32>() {
            Ok(index) => index,
            Err(_) => {
                let name = std::ffi::CString::new(zone).map_err(|_| invalid())?;
                unsafe { libc::if_nametoindex(name.as_ptr()) }
            }
        };
        if scope == 0 {
            return Err(invalid());
        }
        Ok(SocketAddrV6::new(address, port, 0, scope).into())
    } else {
        Ok(SocketAddr::new(host.parse::<IpAddr>().map_err(|_| invalid())?, port))
    }
}

/// A peer may change ports. For scoped IPv6, compare the interface when both
/// endpoints include it; a socket bound to the USB interface supplies the scope.
pub fn same_host(a: SocketAddr, b: SocketAddr) -> bool {
    if a.ip().to_canonical() != b.ip().to_canonical() {
        return false;
    }
    match (a, b) {
        (SocketAddr::V6(a), SocketAddr::V6(b)) => {
            a.scope_id() == 0 || b.scope_id() == 0 || a.scope_id() == b.scope_id()
        }
        _ => true,
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn local_scope_distinguishes_interfaces_with_the_same_peer_address() {
        let expected = scoped_address("fe80::1%4", 0).unwrap();
        assert!(same_host(expected, scoped_address("fe80::1%4", 123).unwrap()));
        assert!(!same_host(expected, scoped_address("fe80::1%5", 123).unwrap()));
        assert!(!same_host(expected, scoped_address("fe80::2%4", 123).unwrap()));
    }
}
