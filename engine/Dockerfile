# The engine that runs models on the owner's computer (dashboard/src/lib/models/box.ts).
#
# Ollama as its makers publish it, without what only NVIDIA graphics cards need:
# 0.7 GB instead of 8.6 GB. Computers with such a card get the full one from them.
FROM ollama/ollama:0.40.26@sha256:668c3d617fb5909328accbb74eb435e2fde5573a6b8227636c6d90fa0abf52b5 AS full
# On ARM it has more of them than on a PC.
RUN rm -rf /usr/lib/ollama/cuda_* /usr/lib/ollama/mlx_cuda_* /usr/lib/ollama/include

# In one step, so that what was taken out isn't in it any more.
FROM scratch
COPY --from=full / /
COPY NOTICES.txt /NOTICES.txt
ENV PATH=/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin OLLAMA_HOST=0.0.0.0:11434
EXPOSE 11434
ENTRYPOINT ["/bin/ollama"]
CMD ["serve"]
