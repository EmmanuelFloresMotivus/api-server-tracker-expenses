# Etapa de construcción
FROM node:18-alpine AS builder

WORKDIR /usr/src/app

# Copiar archivos de definición de dependencias
COPY package*.json ./

# Instalar dependencias
RUN npm install

# Copiar el código fuente
COPY . .

# Exponer el puerto de la aplicación Node.js
EXPOSE 3001

# Comando para ejecutar la aplicación
CMD ["node", "server.js"]