# SchrodingerBuild: /etc/profile reset root's PATH; restore the PATH the container started with (PID 1's
# environment), so a login shell finds the tools the image's ENV PATH names. Nothing from the image is written here.
if [ -r /proc/1/environ ]; then
  sbuild_p=
  while IFS= read -r sbuild_l; do
    case "$sbuild_l" in PATH=*) sbuild_p=${sbuild_l#PATH=}; break ;; esac
  done <<SBUILD_ENV
$(tr '\0' '\n' < /proc/1/environ)
SBUILD_ENV
  if [ -n "$sbuild_p" ]; then PATH=$sbuild_p; export PATH; fi
  unset sbuild_p sbuild_l
fi
