#!/usr/bin/env bash
set -euo pipefail

readonly KIND_VERSION="v0.33.0"
readonly KUBECTL_VERSION="v1.37.0"
readonly KIND_NODE_IMAGE="kindest/node:v1.37.0@sha256:a1ed56cfb0e7b93589bdf97c8cd566405a265939e3620fc4f5de89adff580ae5"
readonly CLUSTER_NAME="github-app-admission"
readonly TOOL_DIR="${PWD}/coverage/admission-tools"
readonly KUBECONFIG_PATH="${PWD}/coverage/admission-kubeconfig"
readonly KIND_CONFIG="${PWD}/test/fixtures/workflow-runner-kind.yaml"

case "$(uname -s)" in
  Darwin) platform_os="darwin" ;;
  Linux) platform_os="linux" ;;
  *) echo "Unsupported operating system: $(uname -s)" >&2; exit 1 ;;
esac
case "$(uname -m)" in
  arm64 | aarch64) platform_arch="arm64" ;;
  x86_64 | amd64) platform_arch="amd64" ;;
  *) echo "Unsupported architecture: $(uname -m)" >&2; exit 1 ;;
esac
readonly platform_os platform_arch
readonly KIND_ASSET="kind-${platform_os}-${platform_arch}"

# Reviewed upstream release digests. Update each version and all four targets together.
case "${platform_os}-${platform_arch}" in
  linux-amd64)
    kind_sha256="aee6151561422756b764a4ae28e7f44cda5af5a9eead3cc9985112b1de8d8e0d"
    kubectl_sha256="6129359f4e1f3848a5572ccb0b26cf28b8ca08cef38c95a765b2f64a2c961a2f"
    ;;
  linux-arm64)
    kind_sha256="20022bee6cfcd5086cb7234d218e3454e6090022f2a8f55d1fa7fcf42c3867a2"
    kubectl_sha256="922df28df248cc00a9e025f947704f1d1482de64ece54cfe57e61f19eaf1eef3"
    ;;
  darwin-amd64)
    kind_sha256="5a99f26f57246dc9319dd294803313197a0f34d33c525b3ea8b655db5916ece0"
    kubectl_sha256="d5276c0f4fde77fc446070290f345944a7f1fda153df6b960e5fde93b7a9bccd"
    ;;
  darwin-arm64)
    kind_sha256="0c8c7dbe5e23594a198b786c4bc13dacc101fa6196b0cb0b23a1ca44e61f4b4f"
    kubectl_sha256="583beedaebe422e71d3f1a96acef8b1fef86ea2f09a45ad01aa6c9ce287c1380"
    ;;
esac
readonly kind_sha256 kubectl_sha256

file_sha256() {
  if command -v sha256sum >/dev/null 2>&1; then
    sha256sum "$1" | awk '{print $1}'
  else
    shasum -a 256 "$1" | awk '{print $1}'
  fi
}

verify_sha256() {
  local file="$1"
  local expected="$2"
  local actual
  actual="$(file_sha256 "${file}")"
  if [[ "${actual}" != "${expected}" ]]; then
    echo "Checksum mismatch for ${file}" >&2
    return 1
  fi
}

prepare_executable() {
  chmod +x "$1"
  if [[ "${platform_os}" == "darwin" ]]; then
    codesign --force --sign - "$1"
  fi
}

mkdir -p "${TOOL_DIR}"
curl --fail --location --silent --show-error \
  "https://kind.sigs.k8s.io/dl/${KIND_VERSION}/${KIND_ASSET}" \
  --output "${TOOL_DIR}/kind"
verify_sha256 "${TOOL_DIR}/kind" "${kind_sha256}"
prepare_executable "${TOOL_DIR}/kind"

curl --fail --location --silent --show-error \
  "https://dl.k8s.io/release/${KUBECTL_VERSION}/bin/${platform_os}/${platform_arch}/kubectl" \
  --output "${TOOL_DIR}/kubectl"
verify_sha256 "${TOOL_DIR}/kubectl" "${kubectl_sha256}"
prepare_executable "${TOOL_DIR}/kubectl"

export PATH="${TOOL_DIR}:${PATH}"
export KUBECONFIG="${KUBECONFIG_PATH}"

cleanup() {
  kind delete cluster --name "${CLUSTER_NAME}" >/dev/null 2>&1 || true
}
trap cleanup EXIT

kind create cluster \
  --name "${CLUSTER_NAME}" \
  --image "${KIND_NODE_IMAGE}" \
  --config "${KIND_CONFIG}" \
  --kubeconfig "${KUBECONFIG_PATH}" \
  --wait 120s
docker exec "${CLUSTER_NAME}-control-plane" \
  grep --fixed-strings --line-regexp 'podPidsLimit: 256' /var/lib/kubelet/config.yaml
bun run scripts/test-workflow-runner-admission.ts
