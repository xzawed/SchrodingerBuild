#!/bin/sh
# Starts the arm64 machine in this container. /files: the pinned downloads. /in: payload.tar and images.tar. /vm: its
# disk (a volume). The three go in as raw read-only disks, which the machine reads as tar files: faster than ssh.
set -eu
cd /vm
if [ ! -f disk.qcow2 ]; then
  cp /files/base.img base.img
  qemu-img create -q -f qcow2 -b base.img -F qcow2 disk.qcow2 40G
  ssh-keygen -q -t ed25519 -N '' -f key
  cat > user-data <<EOT
#cloud-config
hostname: sbuild-arm64
users:
  - name: sbuild
    sudo: ALL=(ALL) NOPASSWD:ALL
    shell: /bin/bash
    ssh_authorized_keys: ["$(cat key.pub)"]
package_update: false
EOT
  printf 'instance-id: sbuild-arm64\n' > meta-data
  genisoimage -quiet -output seed.iso -volid cidata -joliet -rock user-data meta-data
fi
tar -cf /vm/files.tar -C /files docker.tgz docker-buildx node.tar.xz
# The machine is slow: with systemd's default 90 s for a device it ends in emergency mode. Services that only cost time
# are off.
APPEND="root=LABEL=cloudimg-rootfs console=ttyAMA0 systemd.default_device_timeout_sec=900 systemd.default_timeout_start_sec=900"
for unit in snapd.service snapd.socket snapd.seeded.service snapd.apparmor.service unattended-upgrades.service apport.service; do
  APPEND="$APPEND systemd.mask=$unit"
done
drive() { printf -- '-drive if=none,id=%s,format=raw,readonly=on,file=%s -device virtio-blk-pci,drive=%s,serial=%s ' "$1" "$2" "$1" "$1"; }
# shellcheck disable=SC2046
exec qemu-system-aarch64 -machine virt -cpu cortex-a76 -accel tcg,thread=multi,tb-size=1024 -smp 6 -m 6144 \
  -display none -serial file:/vm/console.log -kernel /files/vmlinuz -initrd /files/initrd -append "$APPEND" \
  -drive if=virtio,format=qcow2,file=disk.qcow2,cache=unsafe -drive if=virtio,format=raw,readonly=on,file=seed.iso \
  $(drive files /vm/files.tar) $(drive payload /in/payload.tar) $(drive images /in/images.tar) \
  -netdev user,id=n0,hostfwd=tcp:127.0.0.1:2222-:22 -device virtio-net-pci,netdev=n0,romfile= -device virtio-rng-pci
