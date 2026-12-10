import { MongoClient } from "mongodb";

const globalMongo = globalThis as typeof globalThis & {
  mongoClient?: MongoClient;
};

let client: MongoClient;

export default function getMongoClient(): MongoClient {
  const uri = process.env.MONGODB_URI;
  if (!uri) {
    throw new Error('Missing environment variable: "MONGODB_URI"');
  }

  if (process.env.NODE_ENV === "development") {
    return (globalMongo.mongoClient ??= new MongoClient(uri));
  }
  return (client ??= new MongoClient(uri));
}
