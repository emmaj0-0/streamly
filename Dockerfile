FROM node:24-alpine

WORKDIR /app

RUN apk add --no-cache ffmpeg
COPY package.json server.js public ./
RUN mkdir -p run logs

ENV PORT=8080
EXPOSE 8080

# Run in the foreground; Docker's restart policy supervises the container.
CMD ["node", "server.js", "run"]
