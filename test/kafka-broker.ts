import { createKafkaTestBroker } from "kafka-platform/testing";

const { brokers } = await createKafkaTestBroker();
process.send!(brokers[0]);
