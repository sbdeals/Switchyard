# syntax=docker/dockerfile:1
# Hearing (Moonshine) and speaking (Phonon) for Switchyard, on the processor, with everything they need inside.
# Nothing here runs a program of the target platform, so the image for arm64 is built on amd64 without emulation.
ARG PYTHON=python:3.13-slim@sha256:8ecf205d1da0963036b80808e1d91b2a92c6eb305ecf9e663b5b4934e33d0f1f

FROM --platform=$BUILDPLATFORM ${PYTHON} AS models
COPY fetch_models.py models.lock.jsonl /
# The secret "ca" is for a network that looks into https with a certificate of its own.
RUN --mount=type=secret,id=ca,required=false sh -c '[ -s /run/secrets/ca ] && export SSL_CERT_FILE=/run/secrets/ca; exec python /fetch_models.py /models.lock.jsonl /models'

FROM --platform=$BUILDPLATFORM ${PYTHON} AS libraries
ARG TARGETARCH
COPY requirements.txt /
RUN --mount=type=secret,id=ca,required=false sh -c '[ -s /run/secrets/ca ] && export PIP_CERT=/run/secrets/ca; \
    case "$TARGETARCH" in amd64) cpu=x86_64;; arm64) cpu=aarch64;; *) echo "There is nothing for $TARGETARCH"; exit 1;; esac; \
    exec pip install --root-user-action=ignore --no-cache-dir --no-compile --only-binary=:all: --require-hashes --no-deps --target /libraries \
      --python-version 3.13 --implementation cp --abi cp313 --abi abi3 --abi none \
      --platform manylinux_2_28_$cpu --platform manylinux_2_27_$cpu --platform manylinux_2_17_$cpu --platform manylinux2014_$cpu -r /requirements.txt'
# Of silero-vad only the model is needed, and its program for sherpa-onnx is in there already.
RUN mkdir /detector && mv /libraries/silero_vad/data/silero_vad_16k_op15.onnx /detector/silero_vad.onnx \
 && rm -rf /libraries/bin /libraries/silero_vad /libraries/sherpa_onnx/include /libraries/sherpa_onnx/lib/libsherpa-onnx-c*api.so /libraries/numpy/tests /libraries/numpy/*/tests
# Translated once here instead of at every start: it wakes up half a second faster.
RUN PYTHONPYCACHEPREFIX=/bytecode python -m compileall -q --invalidation-mode unchecked-hash \
      -x 'site-packages|ensurepip|idlelib|pydoc_data|tkinter|turtledemo' /usr/local/lib/python3.13 /libraries

FROM ${PYTHON}
COPY --from=models /models /models
COPY --from=libraries /detector /models/silero-vad
COPY --from=libraries /libraries /libraries
COPY --from=libraries /bytecode /bytecode
COPY NOTICES.txt /NOTICES.txt
COPY voices.jsonl /models/voices/voices.jsonl
COPY server.py /app/server.py
# One heap for all threads: 100 MB less memory, and just as fast.
ENV PYTHONPATH=/libraries PYTHONPYCACHEPREFIX=/bytecode MALLOC_ARENA_MAX=1
USER 10001:10001
EXPOSE 8880
CMD ["python", "/app/server.py"]
