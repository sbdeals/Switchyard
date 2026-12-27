#!/usr/bin/env bash
# Starts a new, empty Ubuntu server inside this machine, for server-test.mjs. GitHub's machines
# aren't like one: they can't restart, and some use port 443 themselves. This is a virtual
# server. The Arm machines can't run one, so there it's a container with the whole system.
#
#   scripts/ci/new-server.sh 24.04 FOLDER
#
# Then use it as ubuntu@10.9.0.2, with the SSH key FOLDER/key.
set -euo pipefail

arch=$(dpkg --print-architecture)
image=https://cloud-images.ubuntu.com/releases/$1/release/ubuntu-$1-server-cloudimg-$arch
dns=/run/systemd/resolve/resolv.conf
cd "$2"
ssh-keygen -q -t ed25519 -N '' -f key
printf '#cloud-config\nssh_authorized_keys: ["%s"]\n' "$(cat key.pub)" > user-data

if [ "$arch" = arm64 ]; then
  touch meta-data
  curl --fail --silent --show-error --location "$image-root.tar.xz" | xz --decompress --threads 0 | docker import - server
  docker network create --subnet 10.9.0.0/24 server
  docker run --detach --tty --name server --hostname server --network server --ip 10.9.0.2 --privileged \
    --volume "$dns:/etc/resolv.conf:ro" --volume /lib/modules:/lib/modules:ro \
    --volume "$PWD/user-data:/var/lib/cloud/seed/nocloud/user-data:ro" \
    --volume "$PWD/meta-data:/var/lib/cloud/seed/nocloud/meta-data:ro" \
    --volume /var/lib/docker --volume /var/lib/containerd \
    server /sbin/init network-config=disabled systemd.mask=systemd-networkd-wait-online.service \
    systemd.mask=systemd-udevd.service systemd.mask=systemd-udev-trigger.service
  docker exec server rm /.dockerenv # Dokploy's installer refuses to run in a container.
  exit
fi

packages="qemu-system-x86 qemu-utils cloud-image-utils"
# The nearest package server sometimes sends only a few kB per second. Then leave it out.
sudo timeout 90 sh -c "apt-get update && apt-get install --yes --download-only --no-install-recommends $packages" ||
  { sudo sed --in-place /azure/d /etc/apt/apt-mirrors.txt; sudo apt-get update; }
# shellcheck disable=SC2086 # Each word is a package.
sudo apt-get install --yes --no-install-recommends $packages

curl --fail --silent --show-error --location --output disk.img "$image.img"
qemu-img resize -f qcow2 disk.img 40G
cat > network <<END
version: 2
ethernets:
  net:
    match: { name: "en*" }
    addresses: [10.9.0.2/24]
    routes: [{ to: default, via: 10.9.0.1 }]
    nameservers: { addresses: [$(awk '/^nameserver/ { print $2; exit }' $dns)] }
END
cloud-localds --network-config=network seed.img user-data

sudo ip tuntap add server mode tap
sudo ip address add 10.9.0.1/24 dev server
sudo ip link set server up
sudo sysctl --write net.ipv4.ip_forward=1
sudo iptables --insert FORWARD --in-interface server --jump ACCEPT
sudo iptables --insert FORWARD --out-interface server --jump ACCEPT
sudo iptables --table nat --append POSTROUTING --source 10.9.0.0/24 ! --out-interface server --jump MASQUERADE
sudo qemu-system-x86_64 -daemonize -enable-kvm -cpu host -smp 4 -m 8G -display none -serial file:console.log \
  -drive file=disk.img,if=virtio -drive file=seed.img,format=raw,if=virtio \
  -netdev tap,id=net,ifname=server,script=no,downscript=no -device virtio-net-pci,netdev=net,romfile=
